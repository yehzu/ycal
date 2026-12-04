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
//   2. that post-meet.sh records why claude failed, by running the real
//      script in summary-only mode against a stub `claude`;
//   3. source tripwires on meetRecorder.ts, whose retry sweep needs
//      Electron and so cannot be called from here.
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

try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best-effort */ }

// ── 3. Tripwires on meetRecorder.ts ─────────────────────────────────────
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
truthy('postProcess: found, with a failure path', post.length > 0 && catchAt > 0);
truthy('postProcess: a successful summary step clears the pending marker',
  /clearSummaryPending\(audioFile\)/.test(post.slice(0, catchAt)));
truthy('postProcess: the failure path records the failed summary',
  /noteSummaryFailure\(eventId, audioFile, title, accountId, message\)/.test(post.slice(catchAt)));
const sweep = fn('retryPendingSummaries');
truthy('sweep: asks the schedule before it runs anything',
  sweep.indexOf('judgeSummaryRetry(') > 0 && sweep.indexOf('judgeSummaryRetry(') < sweep.indexOf('await postProcess('));
truthy('sweep: re-runs the summary step only (summaryOnly), never as an explicit overwrite',
  /await postProcess\(eventId, audioFile, title, accountId, true, extraContext, false\)/.test(sweep));
truthy('sweep: leaves a recording alone while it is in the pipeline',
  /state === 'recording' \|\| r\.state === 'processing' \|\| r\.state === 'uploading'/.test(sweep));
truthy('sweep: one at a time', /if \(summaryRetryRunning\) return report;/.test(sweep));
const boot = fn('startMeetRecorder');
truthy('the sweep runs after launch and on a timer',
  /setTimeout\(\(\) => \{ void retryPendingSummaries\(\); \}/.test(boot)
  && /setInterval\(\(\) => \{ void retryPendingSummaries\(\); \}, SUMMARY_RETRY_SWEEP_MS\)/.test(boot));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
