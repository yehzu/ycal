// Notes from Google Meet recordings — framework-free, like tests/summary-retry.
//
//   npm run test:meet-import
//
// Its ways of being wrong are silent: two Macs downloading the same 1 GB
// file, an import landing on top of a real recording, a broken file retried
// forever, a gigabyte of video left in a temp folder, an account told to
// "sign in again" because a probe timed out. Checked here:
//
//   1. the rules (@shared/meetImport) — pure;
//   2. the orchestration (src/main/meetImport.ts, Electron-free) driven for
//      real in temp folders, with a fake Drive shared by two "Macs", a fake
//      downloader and a fake recorder;
//   3. the ffmpeg command, run for real on generated video (skipped without
//      ffmpeg on PATH);
//   4. source tripwires on the Electron files it plugs into.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function load(entry) {
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true, format: 'esm', platform: 'node', write: false,
    alias: { '@shared': path.join(ROOT, 'src/shared') },
  });
  return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
}

const R = await load('src/shared/meetImport.ts');
const C = await load('src/main/meetImport.ts');

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
};
const truthy = (name, cond, detail = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `\n       ${detail}`}`);
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-22T10:00:00Z');

// ── 1. Rules ────────────────────────────────────────────────────────────
console.log('\n── finding the recording');
{
  const atts = [
    { fileId: 'doc1', mimeType: 'application/vnd.google-apps.document', title: 'Notes by Gemini' },
    { fileId: 'v2', mimeType: 'video/mp4', title: 'Sync (2026-12-22 10:40 GMT+8) - Recording' },
    { fileId: 'v1', mimeType: 'video/mp4', title: 'Sync (2026-12-22 10:02 GMT+8) - Recording' },
    { fileId: 'v1', mimeType: 'video/mp4', title: 'Sync (2026-12-22 10:02 GMT+8) - Recording' },
    { fileId: '', mimeType: 'video/mp4', title: 'no id' },
    { fileId: 'chat', mimeType: 'text/plain', title: 'Chat' },
  ];
  check('only video attachments with a file id, deduped, in title (time) order',
    R.findMeetRecordings(atts).map((r) => r.fileId), ['v1', 'v2']);
  check('no attachments → none', R.findMeetRecordings(undefined), []);
  check('Gemini notes alone are not a recording', R.findMeetRecordings([atts[0]]), []);
}

console.log('\n── permission');
check('drive.readonly granted → ok', R.scopeState(['openid', R.DRIVE_READONLY_SCOPE]), 'ok');
check('full drive scope also reads → ok', R.scopeState(['https://www.googleapis.com/auth/drive']), 'ok');
check('signed in before the scope existed → missing', R.scopeState(['https://www.googleapis.com/auth/drive.appdata']), 'missing');
check('probe failed (offline) → unknown, never "missing"', R.scopeState(null), 'unknown');

console.log('\n── which meetings');
{
  const cand = (over = {}) => ({
    eventId: 'ev1', accountId: 'a', title: 'Sync', start: T0 - 3 * HOUR, end: T0 - 2 * HOUR,
    recordings: [{ fileId: 'v1', title: 'r', mimeType: 'video/mp4' }], ...over,
  });
  const base = { now: T0, since: T0 - 24 * HOUR, hasLocalTake: false, inPipeline: false, archived: false };
  const j = (over = {}, c = {}) => R.judgeEligibility({ ...base, ...over, candidate: cand(c) });
  check('recording, nobody has a note → ok', j(), { ok: true });
  check('no recording', j({}, { recordings: [] }), { ok: false, reason: 'no-recording' });
  check('all-day event', j({}, { allDay: true }), { ok: false, reason: 'all-day' });
  check('ended before the feature started here', j({ since: T0 - HOUR }), { ok: false, reason: 'before-since' });
  check('ended under an hour ago (a Mac that recorded it may still be uploading)',
    j({}, { end: T0 - 30 * MIN }), { ok: false, reason: 'too-recent' });
  check('older than the look-back', j({ since: 0 }, { end: T0 - 4 * 24 * HOUR }), { ok: false, reason: 'too-old' });
  check('this Mac recorded it', j({ hasLocalTake: true }), { ok: false, reason: 'local-take' });
  check('being recorded / processed now', j({ inPipeline: true }), { ok: false, reason: 'in-pipeline' });
  check('a note exists in some archive', j({ archived: true }), { ok: false, reason: 'archived' });
  check('archive could not be asked → NOT imported', j({ archived: null }), { ok: false, reason: 'archive-unknown' });
  check('manual request skips the time window', j({ manual: true, since: T0 }, { end: T0 - MIN }), { ok: true });
  check('manual request still refuses a recorded meeting', j({ manual: true, hasLocalTake: true }), { ok: false, reason: 'local-take' });
}

console.log('\n── claims (one Mac per meeting)');
{
  const f = (name, createdAt, body) => ({ fileId: name, name, createdAt, body });
  const n = (dev) => R.claimFileName('ev1', dev);
  const working = (dev, at, attempts = 0) => R.workingClaim('ev1', dev, 'h', attempts, at);
  check('claim file names are neither archive (meet__) nor synced-dir (intent-ops__) names',
    [R.claimFileName('ab_2026__x', 'dev-1').startsWith('meet__'), R.claimFileName('ab', 'dev-1').split('__')[0]],
    [false, 'meet-import-claim.ab.dev-1.json']);
  check('claim names are claims', R.isClaimFileName(n('A')), true);
  check('archive names are not claims', R.isClaimFileName('meet__ev1.meta.json'), false);
  check('nothing claimed → claim', R.judgeClaims([], 'A', T0), { action: 'claim', attempts: 0 });
  const mine = f(n('A'), T0, working('A', T0));
  check('own live claim → proceed', R.judgeClaims([mine], 'A', T0 + MIN).action, 'proceed');
  const peer = f(n('B'), T0 - 1000, working('B', T0));
  check('a peer claimed first → skip', R.judgeClaims([mine, peer], 'A', T0 + MIN), { action: 'skip', reason: 'held-by-peer', by: 'B' });
  check('…and the peer proceeds', R.judgeClaims([mine, peer], 'B', T0 + MIN).action, 'proceed');
  check('same instant: name order decides, the same on both Macs',
    [R.judgeClaims([f(n('A'), T0, working('A', T0)), f(n('B'), T0, working('B', T0))], 'A', T0).action,
      R.judgeClaims([f(n('A'), T0, working('A', T0)), f(n('B'), T0, working('B', T0))], 'B', T0).action], ['proceed', 'skip']);
  const expired = f(n('B'), T0 - 2 * HOUR, { ...working('B', T0 - 2 * HOUR, 2) });
  check('a peer that stopped renewing (slept, crashed) → claim, its attempts carried',
    R.judgeClaims([expired], 'A', T0), { action: 'claim', attempts: 2 });
  const done = f(n('B'), T0 - HOUR, R.doneClaim(working('B', T0 - HOUR), T0 - 30 * MIN));
  check('done anywhere → skip', R.judgeClaims([done], 'A', T0), { action: 'skip', reason: 'done', by: 'B' });
  check('done → skip even for a manual request…', R.judgeClaims([done], 'A', T0, { manual: true }).action, 'skip');
  check('…unless forced', R.judgeClaims([done], 'A', T0, { manual: true, force: true }).action, 'claim');
  const gaveUp = f(n('B'), T0 - HOUR, R.failedClaim(working('B', T0 - HOUR, 3), 4, 'boom', T0 - 30 * MIN));
  check('gave up → skip', R.judgeClaims([gaveUp], 'A', T0), { action: 'skip', reason: 'gave-up', by: 'B' });
  check('gave up → a manual request may try again', R.judgeClaims([gaveUp], 'A', T0, { manual: true }), { action: 'claim', attempts: 0 });
  const waiting = f(n('A'), T0 - HOUR, R.failedClaim(working('A', T0 - HOUR), 1, 'net', T0 - 10 * MIN));
  check('own waiting claim before its retry → wait', R.judgeClaims([waiting], 'A', T0).action, 'wait');
  check('own waiting claim after its retry → proceed', R.judgeClaims([waiting], 'A', T0 + 10 * MIN).action, 'proceed');
  check('a peer\'s waiting claim keeps the meeting for its owner', R.judgeClaims([waiting], 'B', T0 + 10 * MIN).action, 'skip');
  check('…until one TTL past its retry', R.judgeClaims([waiting], 'B', T0 + 5 * MIN + R.MEET_IMPORT_CLAIM_TTL_MS + 1).action, 'claim');
  const blank = f(n('B'), T0, null);
  check('a claim being written (no body yet) holds for one TTL', R.judgeClaims([blank], 'A', T0 + MIN).action, 'skip');
  check('…then not', R.judgeClaims([blank], 'A', T0 + R.MEET_IMPORT_CLAIM_TTL_MS + 1).action, 'claim');
  check('garbage claim bodies do not parse', [R.parseClaimBody('{'), R.parseClaimBody('{"v":2}'), R.parseClaimBody(null)], [null, null, null]);
}

console.log('\n── retries');
{
  const w = R.workingClaim('ev1', 'A', 'h', 0, T0);
  const waits = [1, 2, 3].map((k) => R.failedClaim(w, k, 'x', T0).retryAt - T0);
  check('backoff 15 min, 1 h, 4 h', waits, [15 * MIN, HOUR, 4 * HOUR]);
  check(`attempt ${R.MEET_IMPORT_MAX_ATTEMPTS} fails → gave up`, R.failedClaim(w, R.MEET_IMPORT_MAX_ATTEMPTS, 'x', T0).state, 'gave-up');
  check('an error is kept short', R.failedClaim(w, 1, 'e'.repeat(1000), T0).lastError.length, 300);
  const old = { fileId: 'o', name: 'o', createdAt: 0, body: R.doneClaim(w, T0 - 40 * 24 * HOUR) };
  const recent = { fileId: 'r', name: 'r', createdAt: 0, body: R.doneClaim(w, T0 - 2 * 24 * HOUR) };
  const live = { fileId: 'l', name: 'l', createdAt: 0, body: R.workingClaim('ev1', 'A', 'h', 0, T0) };
  check('finished claims pruned after 30 days, live ones never', R.claimsToPrune([old, recent, live], T0).map((c) => c.fileId), ['o']);
}

console.log('\n── take naming');
{
  const start = new Date(2026, 11, 22, 9, 5).getTime();
  check('record-meet.sh naming, local stamp', R.takeBaseName('Weekly Sync / 週會', 'abc_20261222T010500Z', start),
    '2026-12-22_0905__Weekly-Sync__abc_20261222T010500Z');
  check('a title with nothing safe → "meeting"', R.takeBaseName('週會', 'e1', start), '2026-12-22_0905__meeting__e1');
}

// ── 2. Orchestration ────────────────────────────────────────────────────
console.log('\n── orchestration (fake Drive, two Macs)');

// One fake Drive appdata per account, shared by every "Mac". createdTime is
// the server's: a counter, so creation order is unambiguous.
function fakeDrive() {
  const files = new Map();
  let seq = 0;
  let clock = 1_000;
  return {
    files,
    store: {
      async listAll(accountId) {
        return [...files.values()].filter((f) => f.account === accountId)
          .map((f) => ({ fileId: f.id, name: f.name, createdAt: f.createdAt, body: null }));
      },
      readFails: false,
      async read(_a, file) {
        if (this.readFails) throw new Error('429 rate limited');
        const f = files.get(file.fileId);
        return { ...file, body: f ? R.parseClaimBody(f.text) : null };
      },
      async write(accountId, name, body, existing) {
        if (existing && files.has(existing.fileId)) {
          files.get(existing.fileId).text = JSON.stringify(body);
          return { ...existing, body };
        }
        const id = `f${++seq}`;
        files.set(id, { id, account: accountId, name, createdAt: clock++, text: JSON.stringify(body) });
        return { fileId: id, name, createdAt: clock - 1, body };
      },
      async remove(_a, fileId) { files.delete(fileId); },
    },
    claimsOf(eventId) {
      return [...files.values()].filter((f) => f.name.startsWith(R.claimNamePrefix(eventId))).map((f) => R.parseClaimBody(f.text));
    },
  };
}

function tmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ycal-meet-import-${label}-`));
}

const MEETING = {
  eventId: 'ev_20261222T020000Z', accountId: 'acct-work', accountEmail: 'me@work.example', organizer: 'boss@work.example',
  title: 'Weekly Sync', start: T0 - 3 * HOUR, end: T0 - 2 * HOUR,
  recordings: [{ fileId: 'vid-1', title: 'Weekly Sync - Recording', mimeType: 'video/mp4' }],
};

// A "Mac": the real importer with every port faked. `drive` is shared.
function mac(drive, deviceId, opts = {}) {
  const work = tmp(`${deviceId}-work`);
  const rec = opts.recordingsDir ?? tmp(`${deviceId}-rec`);
  const log = [];
  const calls = { download: 0, extract: 0, process: 0, notify: [] };
  let now = opts.now ?? T0;
  const archive = opts.archive ?? { exists: false, origin: null };
  const importer = C.createMeetImporter({
    now: () => now,
    deviceId: () => deviceId,
    host: `${deviceId}.local`,
    log: (l) => log.push(l),
    enabled: () => (opts.enabled ? opts.enabled() : true),
    capable: () => ({ ok: true }),
    since: () => T0 - 24 * HOUR,
    accounts: () => opts.accounts ?? [{ id: 'acct-work', email: 'me@work.example' }],
    scopes: async () => (opts.scopes === undefined ? ['openid', R.DRIVE_READONLY_SCOPE] : opts.scopes),
    scopeStateOf: R.scopeState,
    listCandidates: async (accountId) => (opts.listFails ? Promise.reject(new Error('calendar down'))
      : (opts.meetings ?? [MEETING]).map((m) => ({ ...m, accountId, accountEmail: accountId === 'acct-work' ? 'me@work.example' : `${accountId}@x.example` }))),
    getCandidate: async () => MEETING,
    archived: async () => (typeof archive === 'function' ? archive() : archive),
    inPipeline: () => false,
    claims: drive.store,
    download: async (acct, fileId, dest, o) => {
      calls.download++;
      (calls.downloadAccounts ||= []).push(acct);
      if (opts.noAccessFor?.includes(acct)) { const e = new Error('access denied for this account'); e.noAccess = true; throw e; }
      if (opts.beforeDownload) await opts.beforeDownload(o);
      if (opts.downloadFails) { fs.writeFileSync(dest, 'partial'); throw new Error('download stalled'); }
      fs.writeFileSync(dest, `video ${fileId}`);
      o.onProgress?.(10, 10);
    },
    extractAudio: async (inputs, out) => {
      calls.extract++;
      calls.extractInputs = inputs.map((p) => fs.existsSync(p));
      fs.writeFileSync(out, 'm4a');
    },
    probe: async () => (opts.probe ?? { ok: true }),
    process: async ({ audioFile, extraContext }) => {
      calls.process++;
      calls.processed = audioFile;
      calls.extraContext = extraContext;
      calls.claimAtProcess = drive.claimsOf(MEETING.eventId).map((c) => c.state);
      calls.markerAtProcess = fs.existsSync(C.meetImportMarkerPath(audioFile));
      if (opts.processFails) return { ok: false, error: 'whisper failed', transcript: false };
      fs.writeFileSync(audioFile.replace(/\.m4a$/, '.transcript.txt'), '[00:00] SPK1: hi');
      fs.writeFileSync(audioFile.replace(/\.m4a$/, '.summary.md'), '# TL;DR');
      if (opts.uploadPending) fs.writeFileSync(audioFile.replace(/\.m4a$/, '.upload-pending.json'), '{}');
      if (opts.summaryFails) {
        fs.writeFileSync(audioFile.replace(/\.m4a$/, '.summary-pending.json'), '{}');
        return { ok: false, error: 'claude timeout', transcript: true };
      }
      return { ok: true, transcript: true };
    },
    workDir: work,
    recordingsDir: rec,
    notify: (t, b) => calls.notify.push(t),
  });
  return {
    importer, log, calls, work, rec,
    setNow: (t) => { now = t; },
    files: () => fs.readdirSync(rec).sort(),
    workFiles: () => (fs.existsSync(work) ? fs.readdirSync(work) : []),
  };
}

{
  // The happy path, one Mac.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A');
  await A.importer.scan();
  check('downloaded once, extracted once, processed once', [A.calls.download, A.calls.extract, A.calls.process], [1, 1, 1]);
  check('the video existed when extracted…', A.calls.extractInputs, [true]);
  check('…and nothing is left in the temp folder', A.workFiles(), []);
  truthy('the take is an ordinary recordings-folder take, marked as an import, when processed',
    A.calls.markerAtProcess && /^\d{4}-\d{2}-\d{2}_\d{4}__Weekly-Sync__ev_20261222T020000Z\.m4a$/.test(path.basename(A.calls.processed)));
  check('audio and every sibling deleted once done and uploaded', A.files(), []);
  check('claim marked done', drive.claimsOf(MEETING.eventId).map((c) => c.state), ['done']);
  check('…already when the audio landed here (a quit mid-transcription is not re-fetched elsewhere)', A.calls.claimAtProcess, ['done']);
  check('status says done', A.importer.status().jobs.map((j) => [j.eventId, j.state]), [[MEETING.eventId, 'done']]);
  await A.importer.scan();
  check('next scan: the done claim stops a second download', A.calls.download, 1);
}

{
  // Three Macs scanning at the same moment: one download.
  const drive = fakeDrive();
  const macs = ['mac-A', 'mac-B', 'mac-C'].map((d) => mac(drive, d));
  await Promise.all(macs.map((m) => m.importer.scan()));
  check('three Macs at once → exactly one download', macs.reduce((n, m) => n + m.calls.download, 0), 1);
  check('…and one process run', macs.reduce((n, m) => n + m.calls.process, 0), 1);
  check('the losers removed their claims; one done claim remains', drive.claimsOf(MEETING.eventId).map((c) => c.state), ['done']);
}

{
  // A Mac sitting on a live claim keeps the others out.
  const drive = fakeDrive();
  let release;
  const gate = new Promise((r) => { release = r; });
  const A = mac(drive, 'mac-A', { beforeDownload: () => gate });
  const B = mac(drive, 'mac-B');
  const scanning = A.importer.scan();
  await new Promise((r) => setTimeout(r, 20));
  await B.importer.scan();
  check('while A downloads, B does not', B.calls.download, 0);
  check('B reports it left the meeting to another Mac', B.importer.status().jobs.map((j) => j.detail), ['Another Mac is handling it']);
  release();
  await scanning;
  check('A finished it', A.calls.process, 1);
}

{
  // No permission: nothing downloaded, the user told once.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', { scopes: ['https://www.googleapis.com/auth/drive.appdata'] });
  await A.importer.scan();
  await A.importer.scan();
  check('missing drive.readonly → no claim, no download', [drive.files.size, A.calls.download], [0, 0]);
  check('status: needs-permission, account marked missing',
    [A.importer.status().jobs[0]?.state, A.importer.status().accounts[0].scope], ['needs-permission', 'missing']);
  check('one notification per launch, not per scan', A.calls.notify.length, 1);
  const U = mac(fakeDrive(), 'mac-U', { scopes: null });
  await U.importer.scan();
  check('a failed scope probe reads "unknown" and asks nothing of the user', [U.importer.status().accounts[0].scope, U.calls.notify.length], ['unknown', 0]);
}

{
  // Download failures: retried with backoff, counted across Macs, capped.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', { downloadFails: true });
  await A.importer.scan();
  check('failed download leaves nothing behind (temp, take, marker)', [A.workFiles(), A.files()], [[], []]);
  let c = drive.claimsOf(MEETING.eventId)[0];
  check('claim waits: attempt 1, retry in 15 min', [c.state, c.attempts, c.retryAt - T0], ['waiting', 1, 15 * MIN]);
  await A.importer.scan();
  check('before the retry time: no new download', A.calls.download, 1);
  const B = mac(drive, 'mac-B');
  await B.importer.scan();
  check('another Mac leaves A its retry', B.calls.download, 0);
  A.setNow(T0 + 16 * MIN);
  await A.importer.scan();
  c = drive.claimsOf(MEETING.eventId)[0];
  check('retry after 15 min → attempt 2, next wait 1 h', [A.calls.download, c.attempts, c.retryAt - (T0 + 16 * MIN)], [2, 2, HOUR]);
  A.setNow(T0 + 2 * HOUR);
  await A.importer.scan();
  A.setNow(T0 + 7 * HOUR);
  await A.importer.scan();
  c = drive.claimsOf(MEETING.eventId)[0];
  check(`gave up after ${R.MEET_IMPORT_MAX_ATTEMPTS} attempts`, [A.calls.download, c.state, c.attempts], [4, 'gave-up', 4]);
  A.setNow(T0 + 20 * HOUR);
  await A.importer.scan();
  const B2 = mac(drive, 'mac-B2', { now: T0 + 20 * HOUR });
  await B2.importer.scan();
  check('…and nobody tries again on their own', [A.calls.download, B2.calls.download], [4, 0]);
  check('the status shows it gave up', A.importer.status().jobs[0].state, 'gave-up');
}

{
  // A Mac that went to sleep mid-work: its claim expires, another takes over
  // and continues the count.
  const drive = fakeDrive();
  await drive.store.write('acct-work', R.claimFileName(MEETING.eventId, 'mac-Z'),
    R.workingClaim(MEETING.eventId, 'mac-Z', 'z', 2, T0 - 2 * HOUR), null);
  const B = mac(drive, 'mac-B');
  await B.importer.scan();
  check('expired claim taken over', B.calls.download, 1);
  check('the take-over carries the earlier attempts', B.log.some((l) => l.includes('attempt 3')), true);
}

{
  // A real recording reaches the archive while the import downloads.
  const drive = fakeDrive();
  let asks = 0;
  const A = mac(drive, 'mac-A', { archive: () => ({ exists: asks++ > 0, origin: null }) });
  await A.importer.scan();
  check('downloaded, but not processed: a recorded note appeared', [A.calls.download, A.calls.process], [1, 0]);
  check('nothing placed in the recordings folder, temp emptied', [A.files(), A.workFiles()], [[], []]);
  check('claim done (no retry over a recording)', drive.claimsOf(MEETING.eventId).map((c) => c.state), ['done']);
}

{
  // Already a note / already a take: never claimed.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', { archive: { exists: true, origin: null } });
  await A.importer.scan();
  const U = mac(drive, 'mac-U', { archive: { exists: null, origin: null } });
  await U.importer.scan();
  const rec = tmp('taken');
  fs.writeFileSync(path.join(rec, `2026-12-22_1000__Weekly-Sync__${MEETING.eventId}.m4a`), 'real');
  const L = mac(drive, 'mac-L', { recordingsDir: rec });
  await L.importer.scan();
  check('archived / archive unknown / local take → no claim, no download',
    [drive.files.size, A.calls.download, U.calls.download, L.calls.download], [0, 0, 0, 0]);
  check('the real take is untouched', fs.readdirSync(rec), [`2026-12-22_1000__Weekly-Sync__${MEETING.eventId}.m4a`]);
}

{
  // Processing fails before any transcript: retried, nothing kept.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', { processFails: true });
  await A.importer.scan();
  check('take deleted, claim waiting', [A.files(), drive.claimsOf(MEETING.eventId)[0].state], [[], 'waiting']);
}

{
  // The summary fails: the transcript went to the archive and the recorder
  // retries the summary — the take stays until that is over.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', { summaryFails: true });
  await A.importer.scan();
  check('claim done (the recorder owns the summary retry)', drive.claimsOf(MEETING.eventId)[0].state, 'done');
  truthy('take kept while its summary is pending', A.files().some((f) => f.endsWith('.m4a')));
  const pending = path.join(A.rec, A.files().find((f) => f.endsWith('.summary-pending.json')));
  fs.unlinkSync(pending);
  A.importer.sweepTakes();
  check('summary done → take deleted on the next sweep', A.files(), []);
  const B = mac(fakeDrive(), 'mac-B', { summaryFails: true });
  await B.importer.scan();
  const p2 = path.join(B.rec, B.files().find((f) => f.endsWith('.summary-pending.json')));
  const old = (T0 - 8 * 24 * HOUR) / 1000;
  fs.utimesSync(p2, old, old);
  B.importer.sweepTakes();
  check('a summary still failing after a week: the audio is not kept forever', B.files(), []);
  const U = mac(fakeDrive(), 'mac-U', { uploadPending: true });
  await U.importer.scan();
  truthy('upload still pending → take kept for the upload retry', U.files().some((f) => f.endsWith('.m4a')));
}

{
  // Quitting mid-download.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', {
    beforeDownload: (o) => new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(new Error('cancelled')))),
  });
  const p = A.importer.scan();
  await new Promise((r) => setTimeout(r, 20));
  A.importer.stop();
  await p;
  const c = drive.claimsOf(MEETING.eventId)[0];
  check('stop() aborts the download and empties temp; quitting costs no attempt and lets go at once',
    [A.workFiles(), c.state, c.attempts, c.expiresAt <= T0], [[], 'waiting', 0, true]);
}

{
  // `ycal recordings from-meet <id>`.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A');
  const r = await A.importer.request(MEETING.eventId);
  check('manual request answers at once', [r.ok, /^Started "Weekly Sync"/.test(r.message)], [true, true]);
  await A.importer.scan();
  check('…and the import ran', A.calls.process, 1);
  const again = await A.importer.request(MEETING.eventId);
  check('asked again: answered at once from the claim — already made', again.reason, 'done');
  // Reprocess of a Meet-recording note: downloads again, with the context.
  const re = await A.importer.request(MEETING.eventId, { force: true, reprocess: true, extraContext: 'Alice = PM' });
  check('Reprocess is allowed over the earlier import', re.ok, true);
  await A.importer.scan();
  check('…downloads again and runs with the note\'s context', [A.calls.download, A.calls.process, A.calls.extraContext], [2, 2, 'Alice = PM']);
  const G = mac(drive, 'mac-G', { probe: { ok: false, reason: 'it was deleted, or it is no longer shared with you.' } });
  const gone = await G.importer.request(MEETING.eventId, { force: true, reprocess: true });
  check('recording gone → Reprocess says why, at once, and downloads nothing',
    [gone.ok, gone.reason, gone.message, G.calls.download],
    [false, 'unavailable', "The Meet recording can't be downloaded: it was deleted, or it is no longer shared with you.", 0]);
  const N = mac(fakeDrive(), 'mac-N', { scopes: ['openid'] });
  const noPerm = await N.importer.request(MEETING.eventId, { force: true, reprocess: true });
  check('no Drive permission → Reprocess says to sign in again', [noPerm.reason, /sign in again/.test(noPerm.message)], ['no-permission', true]);
  // A note the user deleted: a "done" claim from the delete keeps it away.
  const D = fakeDrive();
  const now0 = T0;
  await D.store.write('acct-work', R.claimFileName(MEETING.eventId, 'mac-Q'),
    { ...R.doneClaim(R.workingClaim(MEETING.eventId, 'mac-Q', 'q', 0, now0), now0), lastError: 'note deleted by the user' }, null);
  const Q = mac(D, 'mac-Q2');
  await Q.importer.scan();
  check('a deleted note does not come back by itself', Q.calls.download, 0);
  const X = mac(fakeDrive(), 'mac-X', { listFails: true });
  await X.importer.scan();
  truthy('a calendar that cannot be read is reported, not read as "no recordings"',
    /calendar down/.test(X.importer.status().lastScanError ?? ''));
}

{
  // A claim that cannot be READ is not "no claim": the meeting is skipped.
  const drive = fakeDrive();
  await drive.store.write('acct-work', R.claimFileName(MEETING.eventId, 'mac-B'),
    R.doneClaim(R.workingClaim(MEETING.eventId, 'mac-B', 'b', 0, T0 - 2 * HOUR), T0 - HOUR), null);
  drive.store.readFails = true;
  const A = mac(drive, 'mac-A');
  await A.importer.scan();
  check('claims unreadable (429) → no download, no new claim', [A.calls.download, drive.files.size], [0, 1]);
}

{
  // The recording is not shared with the claim's account, but with another.
  const drive = fakeDrive();
  const accounts = [{ id: 'acct-work', email: 'me@work.example' }, { id: 'acct-home', email: 'me@home.example' }];
  const A = mac(drive, 'mac-A', { accounts, noAccessFor: ['acct-work'] });
  await A.importer.scan();
  check('403 on one account → the other account downloads it', [A.calls.downloadAccounts, A.calls.process], [['acct-work', 'acct-home'], 1]);
  const B = mac(fakeDrive(), 'mac-B', { noAccessFor: ['acct-work'] });
  await B.importer.scan();
  const c = B.importer.status().jobs[0];
  const claim = [...B.importer.status().jobs][0];
  check('no account may read it → "needs permission", NOT a counted attempt, looked at again in 4 h',
    [c.state, c.attempts ?? 0, c.retryAt - T0], ['needs-permission', 0, C.NO_ACCESS_RETRY_MS]);
}

{
  // A double click on Reprocess queues one job.
  const drive = fakeDrive();
  let release;
  const gate = new Promise((r) => { release = r; });
  const A = mac(drive, 'mac-A', { beforeDownload: () => gate });
  const first = A.importer.scan();
  await new Promise((r) => setTimeout(r, 20));
  const r1 = await A.importer.request('other-event'.replace('other-event', MEETING.eventId), { force: true });
  check('a request while that meeting runs → busy', r1.reason, 'busy');
  release();
  await first;
  const B = mac(fakeDrive(), 'mac-B');
  const q1 = await B.importer.request(MEETING.eventId);
  const q2 = await B.importer.request(MEETING.eventId);
  await B.importer.scan();
  check('two requests in a row → one queued, one "busy", one download', [q1.ok, q2.reason, B.calls.download], [true, 'busy', 1]);
}

{
  // Quit mid-transcription, relaunch, the resumed run fails with no
  // transcript: the take is deleted AND the claim goes back to a retry.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A');
  const base = R.takeBaseName(MEETING.title, MEETING.eventId, MEETING.start);
  fs.writeFileSync(path.join(A.rec, `${base}.m4a`), 'audio');
  fs.writeFileSync(path.join(A.rec, `${base}.meet-import.json`), JSON.stringify({ eventId: MEETING.eventId, accountId: 'acct-work' }));
  await drive.store.write('acct-work', R.claimFileName(MEETING.eventId, 'mac-A'),
    R.doneClaim(R.workingClaim(MEETING.eventId, 'mac-A', 'a', 0, T0 - HOUR), T0 - HOUR), null);
  const write = drive.store.write;
  drive.store.write = async () => { throw new Error('offline'); };
  await A.importer.sweepAndRevert();
  check('offline: the abandoned take is KEPT (it is the only record of the failure)', A.files().length, 2);
  drive.store.write = write;
  await A.importer.sweepAndRevert();
  const c = drive.claimsOf(MEETING.eventId)[0];
  check('online again → take deleted, claim back to waiting (attempt counted)', [A.files(), c.state, c.attempts], [[], 'waiting', 1]);
}

{
  // Processing fails with no transcript AND the retry-claim write fails
  // (offline): the take must survive — the claim still says "done", so it is
  // the only local record — and the next sweep turns the claim back.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', { processFails: true });
  const write = drive.store.write;
  drive.store.write = async (a, n, body, ex) => {
    if (body.state !== 'done' && body.state !== 'working') throw new Error('offline');
    return write.call(drive.store, a, n, body, ex);
  };
  await A.importer.scan();
  check('retry claim not written → take kept (audio + marker)', A.files().length, 2);
  check('…and the claim still says done', drive.claimsOf(MEETING.eventId).map((c) => c.state), ['done']);
  await A.importer.scan();
  check('still offline: next scan keeps it and downloads nothing more', [A.files().length, A.calls.download], [2, 1]);
  drive.store.write = write;
  await A.importer.sweepAndRevert();
  const c = drive.claimsOf(MEETING.eventId)[0];
  check('online again → take deleted, claim back to waiting', [A.files(), c.state, c.attempts], [[], 'waiting', 1]);
}

{
  // Same failure online: the claim goes back to a retry and the take goes.
  const drive = fakeDrive();
  const A = mac(drive, 'mac-A', { processFails: true });
  await A.importer.scan();
  const c = drive.claimsOf(MEETING.eventId)[0];
  check('online failure → take deleted at once, claim waiting', [A.files(), c.state], [[], 'waiting']);
}

{
  // Turned off while a scan is working through several meetings.
  const drive = fakeDrive();
  let on = true;
  const second = { ...MEETING, eventId: 'ev2_20261222T030000Z', end: MEETING.end + 10 * MIN,
    recordings: [{ fileId: 'vid-2', title: 'r2', mimeType: 'video/mp4' }] };
  const A = mac(drive, 'mac-A', { meetings: [MEETING, second], enabled: () => on, beforeDownload: () => { on = false; } });
  await A.importer.scan();
  check('switched off during the first import → the second is not started', A.calls.download, 1);
}

// ── 3. ffmpeg ───────────────────────────────────────────────────────────
console.log('\n── audio extraction (real ffmpeg)');
if (spawnSync('ffmpeg', ['-version']).status !== 0) {
  console.log('skip ffmpeg not on PATH');
} else {
  const dir = tmp('ffmpeg');
  const mk = (name, secs, stereo) => spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${secs}`,
    '-f', 'lavfi', '-i', `color=c=black:s=160x120:d=${secs}`,
    '-map', '1:v', '-map', '0:a', '-c:v', 'libx264', '-c:a', 'aac', '-ac', stereo ? '2' : '1', '-shortest',
    path.join(dir, name)]).status;
  check('test videos made', [mk('a.mp4', 4, true), mk('b.mp4', 2, false)], [0, 0]);
  const run = (inputs, out) => spawnSync('ffmpeg', C.extractAudioArgs(inputs.map((i) => path.join(dir, i)), path.join(dir, out))).status;
  const probe = (file) => {
    const p = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate:format=duration',
      '-of', 'json', path.join(dir, file)], { encoding: 'utf8' });
    const j = JSON.parse(p.stdout);
    return { codec: j.streams[0].codec_name, channels: j.streams[0].channels, rate: j.streams[0].sample_rate,
      secs: Math.round(Number(j.format.duration)), streams: j.streams.length };
  };
  const levels = (file) => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-i', path.join(dir, file), '-filter_complex',
      '[0:a]channelsplit=channel_layout=stereo[l][r];[l]volumedetect[lo];[r]volumedetect[ro]',
      '-map', '[lo]', '-f', 'null', '-', '-map', '[ro]', '-f', 'null', '-'], { encoding: 'utf8' });
    return [...r.stderr.matchAll(/max_volume: (-?[\d.]+) dB/g)].map((m) => Number(m[1]));
  };
  check('one recording → exit 0', run(['a.mp4'], 'one.m4a'), 0);
  check('audio only, stereo AAC 48 kHz like a capture', probe('one.m4a'), { codec: 'aac', channels: 2, rate: '48000', secs: 4, streams: 1 });
  const [l, rgt] = levels('one.m4a').sort((x, y) => y - x);
  truthy('left = the meeting, right = digital silence (< -70 dBFS, post-meet.sh\'s test)', l > -30 && rgt < -70, `levels ${l} / ${rgt}`);
  check('two recordings (stereo + mono) joined in order', [run(['a.mp4', 'b.mp4'], 'two.m4a'), probe('two.m4a').secs], [0, 6]);
}

// ── 4. Tripwires ────────────────────────────────────────────────────────
console.log('\n── tripwires');
{
  const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const auth = src('src/main/auth.ts');
  truthy('auth asks for drive.readonly', /const SCOPES = \[[\s\S]*DRIVE_READONLY_SCOPE[\s\S]*\];/.test(auth));
  const rec = src('src/main/meetRecorder.ts');
  truthy('an import is forced to room mode', /isMeetImportTake\(audioFile\)\) envExtras\.YCAL_SPEAKER_MODE = 'room'/.test(rec));
  truthy('an import never auto-merges', /function autoMergeAfter\([^)]*\): void \{\s*(\/\/[^\n]*\n\s*)*if \(isMeetImportTake\(audioFile\)\) return;/.test(rec));
  const up = rec.slice(rec.indexOf('async function uploadArtifacts'), rec.indexOf('export async function retryPendingUploads'));
  truthy('the upload asks the archive first, and keeps it pending when it cannot',
    /archiveStateAnywhere\(input\.eventId\)/.test(up) && /exists === null[\s\S]*markUploadPending/.test(up));
  truthy('…and never lands on a recorded note', /archive\.exists && archive\.origin !== MEET_IMPORT_ORIGIN/.test(up));
  truthy('an import uploads no audio', /const uploadAudio = imported \? false/.test(up));
  truthy('an import\'s upload is marked pending BEFORE its first request (a quit mid-upload keeps the take)',
    /if \(imported\) \{[\s\S]{0,600}markUploadPending\(input, 'upload in progress'\);\s*const archive = await archiveStateAnywhere/.test(up));
  const arch = src('src/main/meetingArchive.ts');
  const anywhere = arch.slice(arch.indexOf('export async function archiveStateAnywhere'));
  truthy('every account is asked: a recorded note anywhere outranks an import, "maybe" outranks an import',
    /if \(origin !== MEET_IMPORT_ORIGIN\) return \{ exists: true/.test(anywhere) && /imported \?\?= acc\.id;\s*continue;/.test(anywhere)
    && anywhere.indexOf('if (unknown)') < anywhere.indexOf('if (imported)'));
  truthy('an import writes its origin marker before any artifact, and a meta-less import reads as an import',
    /if \(input\.origin\) \{\s*try \{\s*await api\.upsert\(originNameFor/.test(arch)
    && arch.indexOf('await api.upsert(originNameFor') < arch.indexOf("{ kind: 'transcript', file: input.transcriptFile }")
    && /marker = await api\.file\(originNameFor\(eventId\)\)[\s\S]{0,300}origin === MEET_IMPORT_ORIGIN\) \{ imported \?\?= acc\.id; continue; \}/.test(anywhere));
  truthy('a real recording\'s upload clears a stale origin marker', /const stale = await api\.file\(originNameFor/.test(arch));
  truthy('an import records no audioBytes (a real recording may replace it)', /input\.audioFile && !input\.origin/.test(arch));
  const drv = src('src/main/meetImportDrive.ts');
  truthy('the download streams (never buffered)', /responseType: 'stream'/.test(drv) && !/arraybuffer/.test(drv));
  truthy('deleting a note leaves the "leave it alone" claim (in the background, never for ad-hoc ids)',
    /if \(!isAdhocRecordingId\(eventId\)\) void markMeetImportDeclined\(eventId\)/.test(src('src/main/notesStore.ts')));
  truthy('an import that made nothing is not uploaded (its meta would block every retry)',
    /imported && !input\.transcriptFile && !input\.summaryFile/.test(up));
  truthy('claim reads that fail throw (never "no body")', !/catch \{\s*return \{ \.\.\.file, body: null \};/.test(drv));
  truthy('the streamed request has a deadline before its headers arrive', /const headerDeadline = setTimeout/.test(drv));
  truthy('claims are listed by name, not by paging the whole appdata', /q: "name contains 'meet-import-claim\.'"/.test(drv));
  const idx = src('src/main/index.ts');
  truthy('the importer stops with the app', /stopMeetImport\(\)/.test(idx));
  truthy('…and never runs on demo data', /if \(!demo\) startMeetImport\(win\)/.test(idx));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
