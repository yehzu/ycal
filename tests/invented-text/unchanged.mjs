// Everything but a recording the closer look let through goes to post-meet.sh
// exactly as it did before invented text was looked for: the same runs, with
// the same arguments and variables, the same uploads, files and notifications.
// unchanged.json is what the recorder did before that, written by
//   node tests/invented-text/unchanged.mjs --bless
// on that code. Bless again only for a change that is meant.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EVENT, audio, homeEnv, newHome, world } from './world.mjs';

const SELF = fileURLToPath(import.meta.url), GOLDEN = path.join(path.dirname(SELF), 'unchanged.json');
const old = '[00:01] Me: from before\n';
const CASES = {
  'a stop, loud enough': async (w) => { audio(w.m4a, 'loud'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'a stop, its summary fails': async (w) => { audio(w.m4a, 'loud'); w.ctl('fail-summary'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'a stop, the script fails before the transcript': async (w) => { audio(w.m4a, 'loud'); w.ctl('fail-first'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'a stop, nobody there': async (w) => { audio(w.m4a, 'hiss'); w.stopped(); await w.MR.resumeQuitTakes(w.now); },
  'queued when yCal quit': async (w) => {
    w.put('m4a', 'x'); w.put('post-pending.json', JSON.stringify({ eventId: EVENT, title: 'Weekly', accountId: 'acc-1', summaryOnly: false, explicit: false, mergeRun: false }));
    w.MR.resumePendingPostProcess();
  },
  Reprocess: async (w) => { audio(w.m4a, 'quiet'); w.put('transcript.txt', old); await w.MR.reprocessRecording(EVENT, w.m4a, 'Weekly', 'acc-1', 'about Dune'); },
  'Re-summarize': async (w) => { w.put('m4a', 'x'); w.put('transcript.txt', old); await w.MR.resummarizeRecording(EVENT, w.m4a, 'Weekly', 'acc-1', 'about Dune'); },
  'an automatic summary retry': async (w) => {
    w.put('m4a', 'x'); w.put('transcript.txt', old);
    const t = new Date(w.now - 24 * 3600_000).toISOString();
    w.put('summary-pending.json', JSON.stringify({ eventId: EVENT, title: 'Weekly', accountId: 'acc-1', attempts: 1, firstFailedAt: t, lastAttemptAt: t, error: 'x' }));
    await w.MR.retryPendingSummaries();
  },
};

const [, , name] = process.argv;
if (name && name !== '--bless') {
  const w = await world();
  await CASES[name](w);
  await w.settled();
  fs.writeFileSync(path.join(w.HOME, 'result.json'), JSON.stringify(w.seen()));
  process.exit(0);
}
const got = Object.fromEntries(await Promise.all(Object.keys(CASES).map(async (c) => {
  const home = newHome();
  let err = '';
  try {
    const code = await new Promise((r) => {
      const p = spawn(process.execPath, [SELF, c], { env: homeEnv(home), cwd: home, timeout: 60_000 });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', r);
    });
    try { return [c, JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8'))]; } catch { return [c, { error: `exit ${code}: ${err.slice(-1500)}` }]; }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
})));
if (name === '--bless') {
  fs.writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
  console.log(JSON.stringify(got, null, 1));
  process.exit(0);
}
const want = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
let fail = 0;
for (const c of Object.keys(CASES)) {
  if (JSON.stringify(got[c]) === JSON.stringify(want[c])) console.log(`ok       unchanged: ${c}`);
  else { fail++; console.error(`FAIL     unchanged: ${c}\n  want ${JSON.stringify(want[c])}\n  got  ${JSON.stringify(got[c])}`); }
}
console.log(`\n${Object.keys(CASES).length - fail} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
