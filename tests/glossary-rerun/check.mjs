// npm run test:glossary-rerun
// The dictionary's substitution pass of tools/recording/post-meet.sh, run again
// on its own result. A summary-only run (Re-summarize, the automatic retry)
// applies the dictionary to transcript.txt and writes it back, so whatever the
// pass does to a transcript that is already right piles up: "Acme Corp" became
// "Acme Corp Corp", in the transcript, on Drive and in the note.
// Through the real script, with a stub claude. All names here are made up.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const POST = path.join(ROOT, 'tools/recording/post-meet.sh');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-glossary-'));
let bad = 0, n = 0;
const same = (what, got, want) => {
  n++;
  if (JSON.stringify(got) === JSON.stringify(want)) return;
  bad++; console.error(`✗ ${what}\n   got  ${JSON.stringify(got)}\n   want ${JSON.stringify(want)}`);
};

const put = (name, text, mode) => { const f = path.join(T, name); fs.writeFileSync(f, text, mode ? { mode } : undefined); return f; };
const claude = put('claude', '#!/bin/bash\ncat > "$YCAL_TEST_PROMPT_OUT"\necho "## TL;DR"\necho ok\n', 0o755);
const model = put('model', 'x');

/** The spoken lines after each of `times` summary-only runs in a row, and what claude was given in the last. */
function runs(script, rules, lines, times = 3) {
  put('a.m4a', 'x');
  const transcript = put('a.transcript.txt', lines.map((l, i) => `[00:0${i}] Me: ${l}\n`).join(''));
  const filter = put('rules.jsonl', rules.map(([from, to, caseSensitive = false]) => `${JSON.stringify({ from, to, caseSensitive })}\n`).join(''));
  const said = (text) => text.split('\n').filter((l) => /^\[00:0\d\] Me: /.test(l)).map((l) => l.slice(12));
  const after = [];
  for (let i = 0; i < times; i++) {
    const r = spawnSync('/bin/bash', [script, path.join(T, 'a.m4a'), 'Weekly'], { encoding: 'utf8', cwd: T, timeout: 60_000, env: {
      PATH: process.env.PATH, HOME: path.join(T, 'home'), YCAL_SUMMARY_ONLY: '1', YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_BIN: '/usr/bin/true',
      YCAL_WHISPER_MODEL: model, YCAL_TRANSCRIPT_FILTER: filter, YCAL_TEST_PROMPT_OUT: path.join(T, 'prompt') } });
    if (r.status !== 0) return { after: [`exit ${r.status}: ${r.stderr}`], prompt: [] };
    after.push(said(fs.readFileSync(transcript, 'utf8')));
  }
  return { after, prompt: said(fs.readFileSync(path.join(T, 'prompt'), 'utf8')) };
}
const settles = (what, rules, lines, want) => {
  const { after, prompt } = runs(POST, rules, lines);
  same(`${what}: right after the first run`, after[0], want);
  same(`${what}: the second and third change nothing`, after.slice(1), [want, want]);
  same(`${what}: claude reads the same`, prompt, want);
};

// ── the seven lines of 2026-12-29, in made-up words ──────────────────────
// Five hold a correct form its own mis-hearing is part of, two a pair of rules
// where the earlier one's mis-hearing is in what the later one writes.
const RULES = [
  ['Falcon', 'Falcon Deck'],        // the mis-hearing opens the correct form
  ['Desk', 'Help Desk'],            // …or closes it
  ['Orbit', 'Orbit Lab'],           // earlier rule: its mis-hearing is in…
  ['or bit two', 'Orbit Two'],      // …what this later one writes
  ['brim', 'Bram'],
  ['bream', 'brim'],                // what this one writes is itself a mis-hearing
];
const RIGHT = ['we open Falcon Deck today', 'ask the Help Desk first', 'Falcon Deck, then Help Desk', 'the Falcon Deck team', 'is Falcon Deck done',
  'then Orbit Two starts', 'Bram has it'];
settles('a transcript that is already right', RULES, RIGHT, RIGHT);
settles('the same lines as they were heard', RULES,
  ['we open falcon today', 'ask the desk first', 'Falcon, then Desk', 'the Falcon team', 'is falcon done', 'then or bit two starts', 'bream has it'], RIGHT);

// ── what must still be corrected ─────────────────────────────────────────
settles('a mis-hearing beside the correct form', RULES, ['Falcon Deck and falcon'], ['Falcon Deck and Falcon Deck']);
settles('a longer word is not the correct form', RULES, ['the Falcon Decker'], ['the Falcon Deck Decker']);
settles('Chinese, where nothing separates words', [['曉明', '王曉明'], ['福爾肯', 'Falcon Deck'], ['Deck', 'Falcon Deck']],
  ['請曉明看', '請王曉明看', '用福爾肯做', '用 Falcon Deck 做'], ['請王曉明看', '請王曉明看', '用Falcon Deck做', '用 Falcon Deck 做']);
settles('only the case is wrong', [['ops', 'OPS']], ['ops and Ops'], ['OPS and OPS']);
settles('a rule for one case only', [['It', 'IT', true]], ['It said it'], ['IT said it']);
settles('a backslash in a correct form is a backslash', [['share', 'C:\\new']], ['on share'], ['on C:\\new']);
settles('two rules that undo each other come to rest', [['kai', 'Kay'], ['kay', 'Kai']], ['kai and kay'], ['Kai and Kai']);

settles('punctuation at the edge of a word, beside Chinese', [['.NET', '.NET Core'], ['C++', 'Visual C++'], ['Inc.', 'Acme Inc.']],
  ['用.NET 寫', '用 C++寫', '問 Inc.的人', '用.NET Core 寫'], ['用.NET Core 寫', '用 Visual C++寫', '問 Acme Inc.的人', '用.NET Core 寫']);

// A word added to the dictionary later still reaches a transcript that was done.
const done = runs(POST, RULES, ['falcon and zeno'], 1).after[0];
same('a word added since is corrected by the next Re-summarize', [done, ...runs(POST, [...RULES, ['zeno', 'Xeno']], done).after], [['Falcon Deck and zeno'], ...Array(3).fill(['Falcon Deck and Xeno'])]);

// Rules that never settle: once, as before, and never five times over.
same('rules that feed each other are applied once', runs(POST, [['lab ops', 'lab orbit lab']], ['lab ops ops ops ops ops ops ops'], 1).after[0], ['lab orbit lab ops ops ops ops ops ops']);

// ── control: the script before the fix does pile up ──────────────────────
try {
  const before = put('before.sh', execFileSync('git', ['show', 'v0.8.94:tools/recording/post-meet.sh'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }), 0o755);
  const { after } = runs(before, RULES, RIGHT);
  same('control: 0.8.94 changes six of those lines, the last had no such word', RIGHT.map((l, i) => after[0][i] !== l), [true, true, true, true, true, true, false]);
  same('control: …and more each time', after[1][0], 'we open Falcon Deck Deck Deck today');
} catch { console.log('  (no v0.8.94 here: control skipped)'); }

fs.rmSync(T, { recursive: true, force: true });
console.log(bad ? `${bad} of ${n} failed` : `glossary-rerun: ${n} ok`);
process.exit(bad ? 1 : 0);
