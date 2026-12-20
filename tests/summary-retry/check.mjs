// When a failed meeting summary is run again, and what a failure leaves
// behind to explain itself — framework-free, like tests/targets.
//
//   npm run test:summary-retry
//
// The summary step (`claude -p`) is the one part of post-processing that
// depends on things outside this Mac. Until now a failure was final and
// mute: the note kept its transcript, never got a summary, and the
// summary.log that should have said why was 0 bytes. Three things are
// checked here:
//
//   1. the retry schedule (@shared/summaryRetry) — pure;
//   2. that post-meet.sh records why claude failed — in summary.log, next
//      to the recording — and lets none of claude's output leave that
//      folder, by running the real script against a stub `claude`;
//   3. the sweep itself (src/main/summaryRetrySweep.ts, Electron-free), run
//      against a real directory of markers — including that an automatic
//      retry never changes the recorder's skip list;
//   4. source tripwires on meetRecorder.ts for what does need Electron.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/summaryRetry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const {
  SUMMARY_RETRY_MAX_ATTEMPTS: MAX, SUMMARY_RETRY_BACKOFF_MS: BACKOFF,
  summaryRetryDelayMs, judgeSummaryRetry, nextSummaryPending, isSummaryPending,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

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
const T0 = Date.parse('2026-12-01T09:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

// ── 1. The schedule ─────────────────────────────────────────────────────
check('schedule: six attempts in all', MAX, 6);
check('schedule: one wait per retry', BACKOFF.length, MAX - 1);
truthy('schedule: every wait is longer than the one before',
  BACKOFF.every((d, i) => i === 0 || d > BACKOFF[i - 1]), JSON.stringify(BACKOFF));
check('delay after the 1st failure: 10 min', summaryRetryDelayMs(1), 10 * MIN);
check('delay after the 2nd: 30 min', summaryRetryDelayMs(2), 30 * MIN);
check('delay after the 5th: a day', summaryRetryDelayMs(5), 24 * HOUR);
check('delay after the 6th: none — attempts used up', summaryRetryDelayMs(6), null);
check('delay far past the cap: still none', summaryRetryDelayMs(60), null);
check('delay for a nonsense count is the first wait, not zero', summaryRetryDelayMs(0), 10 * MIN);
check('delay for NaN is the first wait', summaryRetryDelayMs(Number.NaN), 10 * MIN);
check('delay for a negative count is the first wait', summaryRetryDelayMs(-3), 10 * MIN);
check('delay for a fractional count rounds down', summaryRetryDelayMs(2.9), 30 * MIN);

const judge = (attempts, lastAttemptAt, now) => judgeSummaryRetry({ attempts, lastAttemptAt }, now);
check('judge: 1 failure, 9 min later → wait until the 10-minute mark',
  judge(1, iso(T0), T0 + 9 * MIN), { action: 'wait', dueAt: T0 + 10 * MIN });
check('judge: 1 failure, exactly 10 min later → retry',
  judge(1, iso(T0), T0 + 10 * MIN), { action: 'retry' });
check('judge: 1 failure, a week later (the Mac was off) → retry',
  judge(1, iso(T0), T0 + 7 * 24 * HOUR), { action: 'retry' });
check('judge: 3 failures, 1 h later → wait for the 2 h mark',
  judge(3, iso(T0), T0 + HOUR), { action: 'wait', dueAt: T0 + 2 * HOUR });
check('judge: 5 failures, 23 h later → still waiting',
  judge(5, iso(T0), T0 + 23 * HOUR), { action: 'wait', dueAt: T0 + 24 * HOUR });
check('judge: 5 failures, 24 h later → the last retry',
  judge(5, iso(T0), T0 + 24 * HOUR), { action: 'retry' });
check('judge: 6 failures → give up, however long ago',
  judge(6, iso(T0), T0 + 365 * 24 * HOUR), { action: 'give-up' });
check('judge: 6 failures a second ago → give up, not wait',
  judge(6, iso(T0), T0 + 1000), { action: 'give-up' });
check('judge: unreadable timestamp → retry now rather than never',
  judge(2, 'not a date', T0), { action: 'retry' });
check('judge: missing timestamp → retry now',
  judge(2, '', T0), { action: 'retry' });
check('judge: timestamp in the future (clock set back) → retry now',
  judge(2, iso(T0 + 5 * HOUR), T0), { action: 'retry' });
check('judge: an unreadable timestamp does not lift the cap',
  judge(6, 'not a date', T0), { action: 'give-up' });

// The whole life of a summary that never succeeds: every retry is taken
// the moment it falls due, and the sweep stops asking after the sixth.
{
  let marker = nextSummaryPending(null, { eventId: 'e1', title: 'Standup', accountId: 'acct', error: 'boom' }, T0);
  let now = T0;
  const taken = [];
  for (let guard = 0; guard < 50; guard++) {
    const v = judgeSummaryRetry(marker, now);
    if (v.action === 'give-up') break;
    if (v.action === 'wait') { now = v.dueAt; continue; }
    taken.push(now - T0);
    marker = nextSummaryPending(marker, { eventId: 'e1', title: 'Standup', error: 'boom again' }, now);
  }
  check('lifecycle: five retries, at +10 min, +40 min, +2 h 40, +8 h 40, +32 h 40',
    taken, [10 * MIN, 40 * MIN, 160 * MIN, 520 * MIN, 1960 * MIN]);
  check('lifecycle: six attempts recorded', marker.attempts, 6);
  check('lifecycle: the first failure time is kept', marker.firstFailedAt, iso(T0));
  check('lifecycle: the account survives retries that did not restate it', marker.accountId, 'acct');
  check('lifecycle: the error is the latest one', marker.error, 'boom again');
}

const first = nextSummaryPending(null, { eventId: 'e2', title: 'T', error: 'x'.repeat(5000) }, T0);
check('marker: first failure counts as attempt 1', first.attempts, 1);
check('marker: no account is null, not undefined', first.accountId, null);
check('marker: the error is capped at its tail', first.error.length, 600);
check('marker: a corrupt previous count restarts at 1',
  nextSummaryPending({ attempts: 'many' }, { eventId: 'e2', title: 'T', error: 'e' }, T0).attempts, 1);
check('marker: a corrupt first-failure time is replaced',
  nextSummaryPending({ attempts: 2, firstFailedAt: 'garbage' }, { eventId: 'e2', title: 'T', error: 'e' }, T0).firstFailedAt, iso(T0));
truthy('marker: a retry after giving up does not carry the gave-up flag',
  !('gaveUp' in nextSummaryPending({ attempts: 6, gaveUp: true, firstFailedAt: iso(T0), lastAttemptAt: iso(T0) },
    { eventId: 'e2', title: 'T', error: 'e' }, T0 + HOUR)));

const files = (transcriptBytes, transcriptMtimeMs, summaryBytes, summaryMtimeMs) =>
  isSummaryPending({ transcriptBytes, transcriptMtimeMs, summaryBytes, summaryMtimeMs });
check('pending: transcript, no summary', files(4000, T0, 0, 0), true);
check('pending: transcript, empty summary file', files(4000, T0, 0, T0 + MIN), true);
check('pending: summary older than the transcript (a failed Re-summarize)', files(4000, T0 + HOUR, 900, T0), true);
check('not pending: summary newer than the transcript', files(4000, T0, 900, T0 + MIN), false);
check('not pending: no transcript — that needs a Reprocess, not a retry', files(0, 0, 0, 0), false);
check('not pending: empty transcript', files(0, T0, 0, 0), false);
check('not pending: no transcript, even with an old summary', files(0, 0, 900, T0), false);

// ── 2. post-meet.sh says why claude failed ──────────────────────────────
const SCRATCH = fs.mkdtempSync('/tmp/ycal-sum-');
const stubClaude = (name, body) => {
  const f = path.join(SCRATCH, name);
  fs.writeFileSync(f, `#!/bin/bash\ncat > /dev/null\n${body}\n`, { mode: 0o755 });
  return f;
};
const model = path.join(SCRATCH, 'model.bin');
fs.writeFileSync(model, 'x');
function summarize(tag, claude) {
  const dir = path.join(SCRATCH, tag);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, '2026-12-01_0900__Standup__ev1');
  fs.writeFileSync(`${base}.m4a`, 'not really audio');
  fs.writeFileSync(`${base}.transcript.txt`, '[00:01] Me: hello\n[00:04] Other: hi there\n');
  const r = spawnSync('/bin/bash', [path.join(ROOT, 'tools/recording/post-meet.sh'), `${base}.m4a`, 'Standup'], {
    encoding: 'utf8',
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: path.join(SCRATCH, 'home'),
      YCAL_SUMMARY_ONLY: '1',
      YCAL_CLAUDE_BIN: claude,
      YCAL_WHISPER_BIN: '/usr/bin/true',
      YCAL_WHISPER_MODEL: model,
    },
    timeout: 60_000,
  });
  const read = (ext) => { try { return fs.readFileSync(`${base}.${ext}`, 'utf8'); } catch { return null; } };
  return { code: r.status, stderr: r.stderr ?? '', stdout: r.stdout ?? '', log: read('summary.log'), summary: read('summary.md'),
    leftovers: fs.readdirSync(dir).filter((n) => /\.summary\.(raw|prompt\.tmp)$/.test(n)) };
}

// How `claude -p` actually fails: the reason on STDOUT, nothing on stderr.
const a = summarize('stdout', stubClaude('claude-stdout', 'echo "Credit balance is too low"; exit 1'));
check('claude fails on stdout: post-meet exits 4', a.code, 4);
truthy('…summary.log is not empty', (a.log ?? '').length > 0, `log=${JSON.stringify(a.log)}`);
truthy('…and holds the reason', /Credit balance is too low/.test(a.log ?? ''), a.log ?? '');
truthy('…and the exit code', /-p exited 1 /.test(a.log ?? ''), a.log ?? '');
truthy('…and the reason reaches stderr, which is what yCal logs', /Credit balance is too low/.test(a.stderr), a.stderr);
check('…no summary.md is written', a.summary, null);
check('…the raw output and prompt temp files are cleaned up', a.leftovers, []);

const b = summarize('stderr', stubClaude('claude-stderr', 'echo "API Error: 529 overloaded" >&2; exit 7'));
check('claude fails on stderr: post-meet exits 4', b.code, 4);
truthy('…the log keeps claude\'s stderr', /API Error: 529 overloaded/.test(b.log ?? ''), b.log ?? '');
truthy('…and adds the exit code', /-p exited 7 /.test(b.log ?? ''), b.log ?? '');
truthy('…and stderr carries it', /API Error: 529 overloaded/.test(b.stderr), b.stderr);

const c = summarize('silent', stubClaude('claude-silent', 'exit 2'));
check('claude fails with no output at all: post-meet exits 4', c.code, 4);
truthy('…the log still is not 0 bytes', /-p exited 2 .*stdout 0 bytes/.test(c.log ?? ''), `log=${JSON.stringify(c.log)}`);

const d = summarize('ok', stubClaude('claude-ok', 'printf "# Standup\\n\\n## TL;DR\\n- said hello\\n"'));
check('control — claude succeeds: post-meet exits 0', d.code, 0);
truthy('…summary.md has the note', /said hello/.test(d.summary ?? ''), `summary=${JSON.stringify(d.summary)}`);
truthy('…and the log records no failure', !/exited/.test(d.log ?? ''), d.log ?? '');

// What leaves the recording's folder. post-meet.sh's stderr is copied by
// yCal into ~/Library/Logs/yCal/recorder.log, the pending marker and the
// status row — so a claude that died half-way through a summary must not
// put meeting content there. Details stay in summary.log, beside the audio.
{
  const partial = '# Board sync\\n\\n## Decisions\\n' + '- SECRET-CONTENT the acquisition closes Friday\\n'.repeat(60);
  const e = summarize('partial', stubClaude('claude-partial', `printf '${partial}'; exit 1`));
  check('claude dies half-way through a summary: post-meet exits 4', e.code, 4);
  truthy('…the partial output is kept in summary.log, next to the recording', /SECRET-CONTENT/.test(e.log ?? ''), (e.log ?? '').slice(0, 200));
  truthy('…and NONE of it reaches stderr', !/SECRET-CONTENT|Board sync|Decisions/.test(e.stderr), e.stderr);
  truthy('…stderr still says what happened', /claude failed \(exit 1\) — details in the recording's summary\.log/.test(e.stderr), e.stderr);

  const noisy = 'Error: ' + 'x'.repeat(400) + ' caf\\303\\251 \\033[31mred\\033[0m';
  const f = summarize('long', stubClaude('claude-long', `printf '${noisy}\\nsecond line with SECRET-CONTENT\\n' >&2; exit 9`));
  const line = f.stderr.split('\n').find((l) => l.includes('claude failed')) ?? '';
  const reason = /claude failed \(exit 9\): (.*) — details in/.exec(line)?.[1] ?? '';
  truthy('a long, messy stderr line: the reason is cut to 200 characters', reason.length > 0 && reason.length <= 200, `len=${reason.length}`);
  truthy('…with control characters and non-ASCII bytes removed', /^[\x20-\x7e]*$/.test(reason), JSON.stringify(reason.slice(-40)));
  truthy('…and only the FIRST line is used', !/SECRET-CONTENT|second line/.test(f.stderr), f.stderr.slice(-300));
  truthy('…while summary.log keeps all of it', /second line with SECRET-CONTENT/.test(f.log ?? ''));
}

// ── 3. The sweep, run for real against a directory of markers ───────────
const sweepBuilt = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/summaryRetrySweep.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const { sweepPendingSummaries, beginAutomaticRetry } = await import(
  'data:text/javascript;base64,' + Buffer.from(sweepBuilt.outputFiles[0].text).toString('base64')
);
{
  const dir = path.join(SCRATCH, 'sweep');
  fs.mkdirSync(dir, { recursive: true });
  const NOW = Date.parse('2026-12-02T10:00:00Z');
  const base = (id) => path.join(dir, `2026-12-01_0900__Weekly-sync__${id}`);
  const put = (id, marker, { audio = true } = {}) => {
    if (audio) fs.writeFileSync(`${base(id)}.m4a`, 'audio');
    fs.writeFileSync(`${base(id)}.transcript.txt`, '[00:01] Me: hi\n');
    if (marker) fs.writeFileSync(`${base(id)}.summary-pending.json`, JSON.stringify(marker));
  };
  const marker = (id, attempts, minutesAgo, extra = {}) => ({
    eventId: id, title: `Title ${id}`, accountId: 'acct-1', attempts,
    firstFailedAt: iso(NOW - 3 * HOUR), lastAttemptAt: iso(NOW - minutesAgo * MIN), error: 'x', ...extra,
  });
  put('due', marker('due', 1, 60));
  fs.writeFileSync(`${base('due')}.extra-context.txt`, 'ACME = the customer');
  put('waiting', marker('waiting', 1, 1));
  put('spent', marker('spent', 6, 600));
  put('busy', marker('busy', 2, 600));
  put('orphan', marker('orphan', 1, 600), { audio: false });
  put('fixed', marker('fixed', 1, 600));
  put('fails', marker('fails', 2, 600));
  // A marker whose JSON is unreadable: the event id comes from the filename.
  put('garbled', null); fs.writeFileSync(`${base('garbled')}.summary-pending.json`, '{not json');

  // The recorder's state, as meetRecorder holds it. 'due' and 'fails' are
  // on the skip list: the user stopped those meetings by hand.
  const recordings = new Map();
  const skipped = new Set(['due', 'fails', 'somebody-else']);
  const skippedBefore = [...skipped].sort();
  const ran = [];
  const logs = [];
  const exists = (id, ext) => fs.existsSync(`${base(id)}.${ext}`);
  const deps = {
    dir,
    now: () => NOW,
    isPending: (audio) => !audio.includes('__fixed.'),
    isBusy: (eventId) => eventId === 'busy',
    run: async (job) => {
      beginAutomaticRetry({ recordings, skipped }, job, NOW - 3 * HOUR);
      ran.push(job);
      // 'fails' fails again (the marker stays, as noteSummaryFailure would
      // leave it); everything else succeeds and its marker goes.
      if (job.eventId !== 'fails') fs.unlinkSync(`${base(job.eventId)}.summary-pending.json`);
    },
    log: (m) => logs.push(m),
  };
  const report = await sweepPendingSummaries(deps);

  check('sweep: runs the markers that are due, and only those',
    ran.map((j) => j.eventId).sort(), ['due', 'fails', 'garbled']);
  const due = ran.find((j) => j.eventId === 'due');
  check('sweep: the job carries what the marker knew',
    [due.title, due.accountId, due.attempt, path.basename(due.audioFile)],
    ['Title due', 'acct-1', 2, '2026-12-01_0900__Weekly-sync__due.m4a']);
  check('sweep: the saved "Reprocess with context" text is handed back, not dropped', due.extraContext, 'ACME = the customer');
  const garbled = ran.find((j) => j.eventId === 'garbled');
  check('sweep: an unreadable marker falls back to the filename for id and title',
    [garbled.title, garbled.accountId, garbled.attempt], ['Weekly sync', undefined, 2]);
  truthy('sweep: a marker still inside its wait is left alone', exists('waiting', 'summary-pending.json') && !ran.some((j) => j.eventId === 'waiting'));
  truthy('sweep: a busy recording is left alone', exists('busy', 'summary-pending.json') && !ran.some((j) => j.eventId === 'busy'));
  truthy('sweep: a marker whose audio is gone is removed', !exists('orphan', 'summary-pending.json'));
  truthy('sweep: a marker whose summary has since appeared is removed, without a run',
    !exists('fixed', 'summary-pending.json') && !ran.some((j) => j.eventId === 'fixed'));
  truthy('sweep: attempts used up → not run, marker kept and flagged',
    !ran.some((j) => j.eventId === 'spent') && JSON.parse(fs.readFileSync(`${base('spent')}.summary-pending.json`, 'utf8')).gaveUp === true);
  check('sweep: the report', report, { retried: 3, stillPending: 3, gaveUp: 1 });
  truthy('sweep: logs a retry, a success and the giving-up',
    logs.some((l) => /summary\(due\) retrying \(attempt 2\)/.test(l)) && logs.some((l) => /summary\(due\) retry succeeded/.test(l))
    && logs.some((l) => /summary\(spent\) still failing after 6 attempts/.test(l)), logs.join('\n'));
  truthy('sweep: the log carries no error text from the marker', !logs.some((l) => /Last error|error:/.test(l)), logs.join('\n'));

  // P1 — the regression this guards: an automatic retry used to clear the
  // event from `skipped` (copied from the user-initiated Re-summarize), and
  // in calendar-trigger mode tick() then restarted a meeting the user had
  // stopped by hand.
  check('automatic retry: the skip list is exactly as it was — retried or not, succeeded or not',
    [...skipped].sort(), skippedBefore);
  check('automatic retry: what it DOES change is the status row', [...recordings.keys()].sort(), ['due', 'fails', 'garbled']);
  check('automatic retry: …to "processing", keeping the original start time',
    [recordings.get('due').state, recordings.get('due').startedAt], ['processing', NOW - 3 * HOUR]);

  // A second pass right away: nothing is due any more, and giving up is
  // not announced twice.
  ran.length = 0; logs.length = 0;
  for (const id of ['fails']) fs.writeFileSync(`${base(id)}.summary-pending.json`, JSON.stringify(marker(id, 3, 0)));
  const again = await sweepPendingSummaries(deps);
  check('second sweep: nothing runs', ran.map((j) => j.eventId), []);
  check('second sweep: the report', again, { retried: 0, stillPending: 3, gaveUp: 1 });
  check('second sweep: silent', logs, []);
  check('second sweep: the skip list is still untouched', [...skipped].sort(), skippedBefore);
}

try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best-effort */ }

// ── 4. Tripwires on meetRecorder.ts ─────────────────────────────────────
// What needs Electron and so cannot be called from here.
const src = fs.readFileSync(path.join(ROOT, 'src/main/meetRecorder.ts'), 'utf8');
const fn = (name) => {
  const start = src.search(new RegExp(`\\n(?:export )?(?:async )?function ${name}\\(`));
  if (start < 0) return '';
  const rest = src.slice(start + 1);
  const end = rest.search(/\n}\n/);
  return end < 0 ? rest : rest.slice(0, end + 2);
};
const post = fn('postProcess');
// The pipeline's own catch is the last one at function-body indent; the
// earlier ones guard sidecar writes.
const catchAt = post.lastIndexOf('\n  } catch (e) {');
const ok = post.slice(0, catchAt);
const failed = post.slice(catchAt);
truthy('postProcess: found, with a failure path', post.length > 0 && catchAt > 0);
truthy('postProcess: a successful summary step clears the pending marker', /clearSummaryPending\(audioFile\)/.test(ok));
truthy('postProcess: the failure path records the failed summary',
  /noteSummaryFailure\(eventId, audioFile, title, accountId, message, background\)/.test(failed));
truthy('postProcess: a background run announces neither its start nor its success',
  /if \(!background\) notify\(summaryOnly \?/.test(ok) && /if \(!background\) \{\s*const n = new Notification\(/.test(ok));
truthy('postProcess: a background failure does not say "transcription failed"',
  /if \(!background\) notify\('yCal · transcription failed'/.test(failed));
truthy('postProcess: a background failure returns before re-uploading unchanged artifacts',
  failed.indexOf('if (background) return;') > 0 && failed.indexOf('if (background) return;') < failed.indexOf('uploadArtifacts('));
const note = fn('noteSummaryFailure');
truthy('the one notification: a background run whose last attempt failed, and it says "summary" (merged summary for a merged record)',
  /if \(background && verdict\.action === 'give-up'\) \{[\s\S]{0,400}const notice = summaryGaveUpNotice\(title, next\.attempts, merged\);\s*notify\(notice\.title, notice\.body\);/.test(note)
  && (note.match(/notify\(/g) ?? []).length === 1);
truthy('the marker and recorder.log get the short reason, not the script\'s stderr',
  /error: reason \}/.test(note) && !/error: message/.test(note) && !/rlog\([^)]*message/.test(note));
const sweep = fn('retryPendingSummaries');
truthy('retryPendingSummaries: never touches the skip list itself',
  sweep.length > 0 && !/skipped\.(delete|add|clear)/.test(sweep));
truthy('retryPendingSummaries: state changes go through beginAutomaticRetry',
  /beginAutomaticRetry\(\{ recordings, skipped \}, job,/.test(sweep));
truthy('retryPendingSummaries: summary-only, not an explicit overwrite, background',
  /await postProcess\(job\.eventId, job\.audioFile, job\.title, job\.accountId, true, job\.extraContext, false, true\)/.test(sweep));
truthy('retryPendingSummaries: one sweep at a time', /if \(summaryRetryRunning\) return /.test(sweep));
truthy('the user-initiated paths still clear the skip list — that one is a deliberate do-over',
  /skipped\.delete\(eventId\)/.test(fn('resummarizeRecording')) && /skipped\.delete\(eventId\)/.test(fn('reprocessRecording')));
// The retry and the other things that run post-meet.sh must never hold the
// same recording at once.
truthy('retryPendingSummaries: a recording with a post-pending marker is left to resumePendingPostProcess',
  /isBusy: \(eventId, audioFile\) => fs\.existsSync\(postPendingPath\(audioFile\)\)\s*\|\| \[\.\.\.recordings\.values\(\)\]\.some/.test(sweep));
truthy('postProcess: a background retry writes no post-pending marker of its own (the resume would rerun it loudly)',
  /if \(!background\) \{\s*try \{\s*fs\.writeFileSync\(postPendingPath\(audioFile\)/.test(post));
truthy('resumePendingPostProcess: skips a recording that already has a status row (a retry in flight included)',
  /if \(!m\.eventId \|\| recordings\.has\(m\.eventId\)\) continue;/.test(fn('resumePendingPostProcess')));
for (const name of ['reprocessRecording', 'resummarizeRecording']) {
  const body = fn(name);
  const guard = body.indexOf("throw new Error('this recording is still being processed");
  truthy(`${name}: refuses while that recording is processing or uploading`,
    guard > 0 && /r\.state === 'processing' \|\| r\.state === 'uploading'/.test(body.slice(0, guard)));
  truthy(`${name}: …before it touches the skip list or the status row`,
    guard > 0 && guard < body.indexOf('skipped.delete(eventId)') && guard < body.indexOf('recordings.set(eventId'));
}
const boot = fn('startMeetRecorder');
truthy('the sweep runs after launch and on a timer',
  /setTimeout\(\(\) => \{ void retryPendingSummaries\(\); \}/.test(boot)
  && /setInterval\(\(\) => \{ void retryPendingSummaries\(\); \}, SUMMARY_RETRY_SWEEP_MS\)/.test(boot));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
