// The intents block in the summary prompt, through the REAL post-meet.sh
// (summary-only mode, stub claude that records its prompt). Review items 9
// and 10, plus: no intents → the line disappears.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const P = await import('data:text/javascript;base64,' + Buffer.from((await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/recorderPrompt.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
})).outputFiles[0].text).toString('base64'));

const SCRATCH = fs.mkdtempSync('/tmp/ycal-intp-');
const claude = path.join(SCRATCH, 'claude');
fs.writeFileSync(claude, `#!/bin/bash\ncat > "$YCAL_TEST_PROMPT_OUT"\necho "## TL;DR"\necho "ok"\n`, { mode: 0o755 });
const model = path.join(SCRATCH, 'model.bin');
fs.writeFileSync(model, 'x');
const BLOCK = '\nThe user\'s intents:\n- work — Work\n\nIn the JSON object, also include "intents".\n';
let n = 0;
function promptFor({ template, block }) {
  const dir = path.join(SCRATCH, `r${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, '2026-12-01_0900__Standup__ev1');
  fs.writeFileSync(`${base}.m4a`, 'x');
  fs.writeFileSync(`${base}.transcript.txt`, '[00:01] Me: hello\n');
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(SCRATCH, 'home'),
    YCAL_SUMMARY_ONLY: '1', YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_BIN: '/usr/bin/true', YCAL_WHISPER_MODEL: model,
    YCAL_TEST_PROMPT_OUT: path.join(dir, 'prompt.txt'),
  };
  if (template !== undefined) { fs.writeFileSync(path.join(dir, 'tmpl.txt'), template); env.YCAL_SUMMARY_PROMPT = path.join(dir, 'tmpl.txt'); }
  if (block !== undefined) { fs.writeFileSync(path.join(dir, 'intents.txt'), block); env.YCAL_INTENTS_BLOCK = path.join(dir, 'intents.txt'); }
  const r = spawnSync('/bin/bash', [path.join(ROOT, 'tools/recording/post-meet.sh'), `${base}.m4a`, 'Standup'], { encoding: 'utf8', cwd: dir, env, timeout: 60_000 });
  if (r.status !== 0) throw new Error(`post-meet exited ${r.status}: ${r.stderr}`);
  return fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
}

let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}`); } };

const none = promptFor({});
check('no intents: the __INTENTS__ line disappears from the built-in prompt', !/__INTENTS__/.test(none) && !/user's intents/.test(none));
const withBlock = promptFor({ block: BLOCK });
check('intents: the block replaces the __INTENTS__ line', /The user's intents:/.test(withBlock) && !/__INTENTS__/.test(withBlock));
check('intents: everything else is the same prompt', withBlock.replace(BLOCK, '') === none);
const customNoJson = promptFor({ template: 'Summarise __TITLE__:\n__TRANSCRIPT__\n', block: BLOCK });
check('item 9: a custom template without the note-JSON sentinel gets no intents block', !/user's intents/.test(customNoJson));
const customJson = promptFor({ template: 'Summarise __TITLE__:\n__TRANSCRIPT__\n===YCAL-NOTE-JSON===\n{}\n', block: BLOCK });
check('item 9: a custom template WITH the sentinel gets the block appended', /The user's intents:/.test(customJson));
check('item 10: the Settings default (Reset) carries no __INTENTS__ line', !/__INTENTS__/.test(P.DEFAULT_SUMMARY_PROMPT_FOR_SETTINGS)
  && P.DEFAULT_SUMMARY_PROMPT_FOR_SETTINGS === P.DEFAULT_SUMMARY_PROMPT.replace('__INTENTS__\n', ''));
check('item 10: saving strips the line', P.stripIntentsPlaceholder('a\n__INTENTS__\nb') === 'a\nb');
const app = fs.readFileSync(path.join(ROOT, 'src/renderer/src/App.tsx'), 'utf8');
check('item 10: App saves the prompt through stripIntentsPlaceholder', /recordingSummaryPrompt: stripIntentsPlaceholder\(recordingSummaryPrompt\)/.test(app));

fs.rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
