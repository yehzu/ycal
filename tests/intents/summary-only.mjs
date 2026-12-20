// Re-summarize is SUMMARY ONLY, end to end: the REAL meetRecorder (bundled,
// `electron` stubbed) runs resummarizeRecording against a scratch HOME, its
// own post-meet.sh copy, a stub whisper that records whether it ran and a
// stub claude that records the env it got. Review round 2: flipping
// resummarizeRecording's own summaryOnly flag must turn this red.
// Everything lives under a temp HOME / userData — nothing real is touched.
//
//   part of: npm run test:intents
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { ROOT, checker } from './store-harness.mjs';

const T = checker();
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-sumonly-'));
const ycal = path.join(HOME, '.ycal');
const recDir = path.join(HOME, 'Recordings', 'yCal');   // recordingsDir() under the temp HOME
fs.mkdirSync(recDir, { recursive: true }); fs.mkdirSync(path.join(ycal, 'recordings'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'tools/recording/post-meet.sh'), path.join(ycal, 'post-meet.sh'));
const log = path.join(HOME, 'calls.log');
const claude = path.join(HOME, 'claude');
fs.writeFileSync(claude, `#!/bin/bash\ncat > /dev/null\necho "claude YCAL_SUMMARY_ONLY=\${YCAL_SUMMARY_ONLY:-unset}" >> "${log}"\necho "## TL;DR"\necho "ok"\n`, { mode: 0o755 });
const whisper = path.join(HOME, 'whisper');
fs.writeFileSync(whisper, `#!/bin/bash\necho "whisper ran" >> "${log}"\nexit 1\n`, { mode: 0o755 });
const model = path.join(HOME, 'model.bin'); fs.writeFileSync(model, 'x');
const base = path.join(recDir, '2026-12-01_0900__Standup__ev1');
fs.writeFileSync(`${base}.m4a`, 'x'.repeat(2048));
fs.writeFileSync(`${base}.transcript.txt`, '[00:01] Me: hello\n');

const stub = `
const noop = () => {}; const UD = ${JSON.stringify(path.join(HOME, 'userData'))};
export const app = { getPath: () => UD, getAppPath: () => ${JSON.stringify(ROOT)}, isPackaged: false, getVersion: () => '0.0.0-test', on: noop, whenReady: () => Promise.resolve(), getName: () => 'ycal-test' };
export class BrowserWindow { static getAllWindows() { return []; } }
export class Notification { static isSupported() { return false; } constructor() {} show() {} on() {} }
export const powerMonitor = { on: noop }; export const powerSaveBlocker = { start: () => 0, stop: noop, isStarted: () => false };
export const shell = { openPath: async () => '', showItemInFolder: noop };
export const ipcMain = { handle: noop, on: noop }; export const safeStorage = { isEncryptionAvailable: () => false };
export const net = {}; export const dialog = {}; export const screen = {}; export const nativeTheme = { on: noop };
export default { app };
`;
const out = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/meetRecorder.ts')], bundle: true, format: 'esm', platform: 'node', write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') }, logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'electron-stub', setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: stub, loader: 'js' }));
  } }],
});
const bundle = path.join(HOME, 'meetRecorder.mjs');
fs.writeFileSync(bundle, out.outputFiles[0].text);

// The recorder reads HOME (its ~/.ycal) at import time: switch first.
process.env.HOME = HOME;
Object.assign(process.env, { YCAL_CLAUDE_BIN: claude, YCAL_WHISPER_BIN: whisper, YCAL_WHISPER_MODEL: model });
const M = await import(bundle);

let err = null;
try { await M.resummarizeRecording('ev1', `${base}.m4a`, 'Standup'); } catch (e) { err = e; }
const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
T.check('resummarizeRecording ran post-meet.sh to the summary step', /claude /.test(calls), { err: err && String(err), calls });
T.check('summary only: post-meet.sh got YCAL_SUMMARY_ONLY=1', /claude YCAL_SUMMARY_ONLY=1/.test(calls), calls);
T.check('summary only: whisper never ran (no re-transcription)', !/whisper ran/.test(calls), calls);

fs.rmSync(HOME, { recursive: true, force: true });
T.done();
