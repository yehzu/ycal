// RecorderSetup — probe + install the recording-pipeline dependencies.
//
// Trigger story: the Settings → Recording tab calls `getRecorderSetupStatus`
// on open to render the "what's missing" grid, and `runRecorderSetup`
// when the user clicks "Install". The runner streams progress over an
// IPC push channel; the renderer keeps a transcript and updates the
// status grid live. `ycal recorder status` / `ycal recorder setup` (cli.ts)
// call the same probe and the same runners, so a terminal and the Settings
// button can never disagree about what "ready" means.
//
// What we DO install:
//   * Homebrew formulae (ffmpeg, whisper-cpp) via `brew install`.
//   * The whisper ggml model via `curl` (no auth, ~1.5 GB).
//
// What we DON'T install:
//   * Homebrew itself — it's a system-level commitment that should be
//     the user's explicit choice. We tell them what to run instead.
//   * The Claude CLI — it lives outside brew, ships with Claude Code.
//
// Paths are resolved at run time because Apple Silicon brew lives in
// `/opt/homebrew` and Intel brew in `/usr/local`. We also patch the
// child-process PATH so brew + curl can find git, openssl, gpg, etc.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { BrowserWindow } from 'electron';
import { IPC } from '@shared/types';
import type { RecorderSetupProgress, RecorderSetupStatus } from '@shared/types';
import { getModelById } from '@shared/whisperModels';
import { getUserShellPath } from './userShellPath';
import { getUiSettings } from './settings';

const MODELS_DIR = path.join(os.homedir(), '.ycal', 'models');
const TAP_BIN = path.join(os.homedir(), '.ycal', 'bin', 'coreaudio-tap');
const REC_FFMPEG_BIN = path.join(os.homedir(), '.ycal', 'bin', 'ycal-ffmpeg');
const RECORD_SH = path.join(os.homedir(), '.ycal', 'record-meet.sh');
const POST_SH = path.join(os.homedir(), '.ycal', 'post-meet.sh');
const DIARIZE_VENV = path.join(os.homedir(), '.ycal', 'diarize-venv');
const DIARIZE_VENV_PY = path.join(DIARIZE_VENV, 'bin', 'python');

// Dependency stack for diarization: NVIDIA Nemotron-3-Diarization run
// through Hugging Face Transformers (replaced pyannote.audio 4.x +
// speaker-diarization-community-1 — see tools/recording/diarize.py for why).
// Transformers supports the model only on main, not in any PyPI release
// (5.17.0 lacks it), so we pin the exact commit validated on Apple Silicon
// (5.18.0.dev0; Python 3.10, 3.12, 3.13; 2026-09-27). librosa computes the mel filters
// the feature extractor needs; torchaudio is no longer used. Needs `git` on
// PATH for the git+ install (runDiarizeSetup checks it up front).
//
// The pin doubles as the readiness gate: a venv counts as ready only when
// its transformers came from exactly this commit (see diarizeVenvOk), so
// bumping it — or a leftover pyannote venv — reads as "stale, re-run Setup"
// instead of silently running whatever is installed.
export const DIARIZE_TRANSFORMERS_COMMIT = '96331a9f93b72697f160a958d2883d4b49a56739';
const DIARIZE_PINS = [
  `transformers @ git+https://github.com/huggingface/transformers@${DIARIZE_TRANSFORMERS_COMMIT}`,
  'librosa',
  'torch',
];

// Resolve the user's chosen whisper model into a concrete path + URL.
// Reads the live settings each call so a model swap from Settings →
// Recording takes effect on the very next setup probe / install run.
function activeModel(): { path: string; url: string; sizeBytes: number; id: string } {
  const m = getModelById(getUiSettings().recordingWhisperModel);
  return {
    id: m.id,
    path: path.join(MODELS_DIR, m.filename),
    url: m.url,
    sizeBytes: m.sizeBytes,
  };
}

// Exposed for meetRecorder.postProcess so it can pass YCAL_WHISPER_MODEL
// to post-meet.sh — the script reads the env, falls back to the legacy
// hard-coded path otherwise. Keeps the model selection a one-place
// concern.
export function getActiveModelPath(): string {
  return activeModel().path;
}

// Search prefixes for binaries. Order matters — we prefer brew prefixes
// over /usr/bin because that's where the up-to-date versions live.
const SEARCH_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

function whichOf(name: string): string | null {
  const seen = new Set<string>();
  // We walk three PATH sources in priority order: our brew-prefix
  // hardcoded list, process.env.PATH (whatever launchd handed us — often
  // stripped), and the user's actual shell PATH discovered via
  // `zsh -ilc 'echo $PATH'` at boot. The third source is the only one
  // that finds tools installed in places like
  // /Applications/cmux.app/Contents/Resources/bin (claude) or
  // ~/.local/bin (user-scoped pipx installs) — anywhere the user's
  // .zshrc / .zprofile reaches.
  const userPath = getUserShellPath();
  const allDirs = [
    ...SEARCH_DIRS,
    ...(process.env.PATH ?? '').split(':'),
    ...(userPath ?? '').split(':'),
  ];
  for (const dir of allDirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && (st.mode & 0o111)) return p;
    } catch { /* not present, try next */ }
  }
  return null;
}

function fileSize(p: string): number {
  try { return fs.statSync(p).size; } catch { return 0; }
}

// Find a system Python suitable for the diarize venv, in order of
// preference. The stack ran end to end on 3.12 and 3.13 (librosa 1.0) and
// on 3.10 (pip resolves librosa 0.11 there, since 1.0 needs 3.12); 3.10 is
// Transformers' floor, and 3.11 sits in between.
//
// Pyenv quirk: ~/.pyenv/shims/python3.X is a dispatch script that only
// works when that version is in `pyenv global` or `pyenv local`. A user
// who has 3.12.10 installed but pyenv global'd to 3.8 will see the
// shim file exist (whichOf finds it) but execution returns
// "pyenv: python3.12: command not found". So we prefer the REAL binary
// inside ~/.pyenv/versions/3.12.X/bin/python3.12 over the shim, and
// verify every candidate with a quick probe before accepting it.
const DIARIZE_PY_MINORS = ['3.12', '3.13', '3.11', '3.10'];
function findCompatiblePython(): string | null {
  for (const v of DIARIZE_PY_MINORS) {
    const p = findPythonByMinor(v);
    if (p) return p;
  }
  // Generic `python3` last — only acceptable if it actually runs and
  // reports a version in our supported range.
  const generic = whichOf('python3');
  if (generic && verifyPythonVersion(generic, DIARIZE_PY_MINORS)) {
    return generic;
  }
  return null;
}

// Look for a `python3.<minor>` install, preferring direct binaries over
// pyenv shims so users with multiple versions installed but a different
// `pyenv global` setting still get a working venv.
function findPythonByMinor(minor: string): string | null {
  // 1. Direct pyenv version binaries — bypass the shim entirely.
  try {
    const versionsDir = path.join(os.homedir(), '.pyenv', 'versions');
    const versions = fs.readdirSync(versionsDir).sort().reverse();
    for (const v of versions) {
      if (!v.startsWith(`${minor}.`)) continue;
      const real = path.join(versionsDir, v, 'bin', `python${minor}`);
      try {
        const st = fs.statSync(real);
        if (st.isFile() && (st.mode & 0o111) && verifyPythonVersion(real, [minor])) return real;
      } catch { /* keep looking */ }
    }
  } catch { /* no pyenv */ }

  // 2. Homebrew / system: `which python3.X` then verify it executes.
  const found = whichOf(`python${minor}`);
  if (found && verifyPythonVersion(found, [minor])) {
    return found;
  }
  return null;
}

// Run the candidate and return true if it reports one of the allowed minor
// versions AND can import lzma. Catches pyenv shims dispatching to a missing
// install (the shim file exists but exits non-zero), and Pythons built
// without xz (common with pyenv when xz headers were absent): they lack
// _lzma, which librosa needs through pooch, so a venv built on one passes
// Setup yet fails every recording with "No module named '_lzma'".
function verifyPythonVersion(pythonPath: string, allowedMinors: string[]): boolean {
  try {
    const out = require('node:child_process').execFileSync(
      pythonPath,
      ['-c', 'import lzma, sys; print("Python %d.%d" % sys.version_info[:2])'],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000 },
    );
    const m = /Python\s+3\.(\d+)/.exec(out);
    if (!m) return false;
    return allowedMinors.some((mn) => mn === `3.${m[1]}`);
  } catch {
    return false;
  }
}

// Read the commit the venv's transformers was installed from, cheaply:
// pip records it in the dist-info's direct_url.json (PEP 610) for a git+
// install — no subprocess, no slow `import transformers` (which pulls in
// torch and costs several seconds). Null when the venv or package is
// absent, or transformers came from PyPI (no commit recorded) — both of
// which leave the venv not ready. A pre-Nemotron pyannote venv lands here
// too: it has no transformers at all.
export function getDiarizeTransformersCommit(): string | null {
  try {
    const libDir = path.join(DIARIZE_VENV, 'lib');
    const pyDirs = fs.readdirSync(libDir).filter((d) => /^python3\.\d+$/.test(d));
    for (const py of pyDirs) {
      const sp = path.join(libDir, py, 'site-packages');
      let entries: string[];
      try { entries = fs.readdirSync(sp); } catch { continue; }
      for (const e of entries) {
        if (!/^transformers-[^-]+\.dist-info$/i.test(e)) continue;
        try {
          const du = JSON.parse(fs.readFileSync(path.join(sp, e, 'direct_url.json'), 'utf-8'));
          const commit = du?.vcs_info?.commit_id;
          return typeof commit === 'string' ? commit : null;
        } catch { return null; }
      }
    }
  } catch { /* venv absent */ }
  return null;
}

// True when the marker exists AND transformers is the pinned commit.
function diarizeVenvOk(): boolean {
  try {
    const st = fs.statSync(DIARIZE_VENV_PY);
    if (!st.isFile() || !(st.mode & 0o111)) return false;
  } catch { return false; }
  if (!fs.existsSync(path.join(DIARIZE_VENV, '.ycal-diarize-ready'))) return false;
  return getDiarizeTransformersCommit() === DIARIZE_TRANSFORMERS_COMMIT;
}

// Marker present (a venv was built at some point) regardless of version.
// Used to distinguish "never set up" from "set up but outdated".
function diarizeMarkerPresent(): boolean {
  try {
    const st = fs.statSync(DIARIZE_VENV_PY);
    if (!st.isFile()) return false;
  } catch { return false; }
  return fs.existsSync(path.join(DIARIZE_VENV, '.ycal-diarize-ready'));
}

export function getRecorderSetupStatus(): RecorderSetupStatus {
  const brew = whichOf('brew');
  const ffmpeg = whichOf('ffmpeg');
  const whisperCli = whichOf('whisper-cli');
  const claude = whichOf('claude');
  const model = activeModel();
  const modelSize = fileSize(model.path);
  // A truncated download is worse than nothing — accept only when the
  // file is within 5% of the expected size. Catches abandoned partials
  // that the user's filesystem might have kept around after a network
  // hiccup or yCal crash.
  const modelOk = modelSize > model.sizeBytes * 0.95;
  const tapOk = (() => {
    try {
      const st = fs.statSync(TAP_BIN);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch { return false; }
  })();
  // Not part of `ready`: without it record-meet.sh records with the ffmpeg on
  // PATH, which works but, before 9.1, loses 10-20% of the sound.
  const recorderFfmpegOk = (() => {
    try {
      const st = fs.statSync(REC_FFMPEG_BIN);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch { return false; }
  })();
  const scriptsOk = fs.existsSync(RECORD_SH) && fs.existsSync(POST_SH);
  const diarizeOk = diarizeVenvOk();
  // A venv was built but not for the current engine (a pre-Nemotron
  // pyannote venv, or an older transformers pin) → "stale" (prompts
  // re-setup) rather than "not installed".
  const diarizeStale = diarizeMarkerPresent() && !diarizeOk;

  return {
    brew: { installed: brew !== null, path: brew },
    ffmpeg: { installed: ffmpeg !== null, path: ffmpeg },
    whisperCli: { installed: whisperCli !== null, path: whisperCli },
    claude: { installed: claude !== null, path: claude },
    whisperModel: { installed: modelOk, path: model.path, sizeBytes: modelSize },
    scripts: { installed: scriptsOk },
    coreaudioTap: { installed: tapOk, path: TAP_BIN },
    recorderFfmpeg: { installed: recorderFfmpegOk, path: REC_FFMPEG_BIN },
    diarizeVenv: {
      installed: diarizeOk,
      venvPath: DIARIZE_VENV,
      pythonPath: findCompatiblePython(),
      transformersCommit: getDiarizeTransformersCommit(),
      stale: diarizeStale,
    },
    ready: ffmpeg !== null && whisperCli !== null && modelOk && tapOk && scriptsOk,
  };
}

// ── Setup runner ────────────────────────────────────────────────────────

// Two callers drive the runners: Settings → Recording (fire-and-forget over
// IPC, progress pushed to the window) and `ycal recorder setup` (awaits the
// result, progress streamed to the terminal through onRecorderSetupProgress).
// Both see the same progress events whoever started the run, so the Settings
// log fills in while a CLI-started setup is running, and vice versa.
export type RecorderSetupKind = 'deps' | 'diarize';
export interface RecorderSetupResult {
  ok: boolean;
  // Populated when ok is false — the same text as the terminal 'error' event.
  error?: string;
}
export interface RecorderSetupJob {
  kind: RecorderSetupKind;
  promise: Promise<RecorderSetupResult>;
}

let inFlight: RecorderSetupJob | null = null;
let mainWindowRef: BrowserWindow | null = null;
const progressListeners = new Set<(p: RecorderSetupProgress) => void>();

export function bindRecorderSetup(win: BrowserWindow): void {
  mainWindowRef = win;
}

export function onRecorderSetupProgress(
  handler: (p: RecorderSetupProgress) => void,
): () => void {
  progressListeners.add(handler);
  return () => { progressListeners.delete(handler); };
}

// The run currently holding the gate, if any — lets the CLI follow a setup
// started from Settings (or by an earlier CLI call whose client timed out)
// instead of bouncing off "already in progress".
export function getRecorderSetupInFlight(): RecorderSetupJob | null {
  return inFlight;
}

function pushProgress(payload: RecorderSetupProgress): void {
  for (const h of progressListeners) {
    try { h(payload); } catch { /* a listener must not break the run */ }
  }
  const win = mainWindowRef;
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send(IPC.RecorderSetupProgress, payload); } catch { /* best-effort */ }
}

// Terminal failure: tell every listener, and hand the same text back to an
// awaiting caller.
function fail(error: string): RecorderSetupResult {
  pushProgress({ phase: 'error', error });
  return { ok: false, error };
}

// One setup at a time: the deps installer and the diarize venv builder share
// this gate so neither the UI nor the CLI can run two at once (two pip runs
// against one venv would corrupt it).
function runExclusive(
  kind: RecorderSetupKind,
  body: () => Promise<RecorderSetupResult>,
): Promise<RecorderSetupResult> {
  if (inFlight) return Promise.resolve(fail('setup already in progress'));
  const job: RecorderSetupJob = { kind, promise: Promise.resolve({ ok: false }) };
  inFlight = job;
  job.promise = body().finally(() => {
    if (inFlight === job) inFlight = null;
  });
  return job.promise;
}

function streamLine(line: string): void {
  if (!line.trim()) return;
  pushProgress({ phase: 'brew', line });   // phase replaced per-call below
}

// Run an external command with PATH set to the brew dirs so brew can
// shell out to its own helpers. Streams stdout + stderr line-by-line via
// `onLine` so the UI can render incrementally. Resolves with exit code.
function runStreaming(
  cmd: string,
  args: string[],
  onLine: (line: string) => void,
): Promise<{ code: number; ok: boolean }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: [...SEARCH_DIRS, process.env.PATH ?? ''].filter(Boolean).join(':'),
      // brew is interactive by default — disable analytics prompts +
      // hint suppression to keep output focused on the work.
      HOMEBREW_NO_AUTO_UPDATE: '1',
      HOMEBREW_NO_ANALYTICS: '1',
      HOMEBREW_NO_ENV_HINTS: '1',
      HOMEBREW_NO_INSTALL_CLEANUP: '1',
    };
    const proc = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const decode = (chunk: Buffer): void => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        if (line) onLine(line);
      }
    };
    proc.stdout.on('data', decode);
    proc.stderr.on('data', decode);
    proc.on('error', (e) => {
      onLine(`error: ${e.message}`);
      resolve({ code: -1, ok: false });
    });
    proc.on('exit', (code) => resolve({ code: code ?? -1, ok: code === 0 }));
  });
}

// Download to a temp file then rename — so a half-completed download
// isn't picked up as "model installed" on the next probe. Reports a
// rough 0..100 percentage based on Content-Length when curl supplies it
// (we count `%` glyphs from --progress-bar output). Uses whichever
// model the user has selected in UiSettings, falling back to the
// large-v3-turbo default.
async function downloadModel(): Promise<{ ok: boolean; error?: string }> {
  const model = activeModel();
  fs.mkdirSync(path.dirname(model.path), { recursive: true });
  const tmp = `${model.path}.partial`;
  const result = await runStreaming(
    '/usr/bin/curl',
    ['-L', '--fail', '--retry', '3', '--retry-delay', '2',
     '--progress-bar', '-o', tmp, model.url],
    (line) => {
      const m = /(\d+(?:\.\d+)?)\s*%/.exec(line);
      const pct = m ? Math.min(100, Math.max(0, parseFloat(m[1]))) : undefined;
      pushProgress({ phase: 'model', line, modelPercent: pct });
    },
  );
  if (!result.ok) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    return { ok: false, error: `curl exited with code ${result.code}` };
  }
  try {
    fs.renameSync(tmp, model.path);
  } catch (e) {
    return { ok: false, error: `rename failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { ok: true };
}

export function runRecorderSetup(): Promise<RecorderSetupResult> {
  return runExclusive('deps', installDeps);
}

async function installDeps(): Promise<RecorderSetupResult> {
  try {
    pushProgress({ phase: 'starting' });

    const status = getRecorderSetupStatus();

    if (!status.brew.installed) {
      const msg = 'Homebrew is not installed. yCal won\'t install it for you — '
        + 'open Terminal and run:\n  /bin/bash -c "$(curl -fsSL '
        + 'https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';
      return fail(msg);
    }

    // Step 1: brew install whatever's missing among ffmpeg + whisper-cpp.
    const formulae: string[] = [];
    if (!status.ffmpeg.installed)     formulae.push('ffmpeg');
    if (!status.whisperCli.installed) formulae.push('whisper-cpp');
    if (formulae.length > 0) {
      pushProgress({ phase: 'brew', line: `$ brew install ${formulae.join(' ')}` });
      const brewResult = await runStreaming(
        status.brew.path!,
        ['install', ...formulae],
        (line) => pushProgress({ phase: 'brew', line }),
      );
      if (!brewResult.ok) {
        return fail(`brew install ${formulae.join(' ')} exited with code ${brewResult.code}`);
      }
    } else {
      pushProgress({ phase: 'brew', line: '(no brew formulae missing)' });
    }

    // Step 2: download whisper model if absent or truncated.
    if (!status.whisperModel.installed) {
      pushProgress({ phase: 'model', line: `Downloading model → ${activeModel().path}` });
      const dl = await downloadModel();
      if (!dl.ok) {
        return fail(dl.error ?? 'model download failed');
      }
    } else {
      pushProgress({ phase: 'model', line: '(model already present)' });
    }

    pushProgress({ phase: 'done' });
    return { ok: true };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

// Build the diarize venv: create it from a compatible system Python,
// install the pinned transformers/librosa/torch stack, then drop a
// sentinel marker so the next status probe sees it as ready. Any existing
// venv that isn't ready (built for an older engine, e.g. pyannote, or an
// unfinished setup) is rebuilt from scratch rather than patched, so no
// leftover package can shadow the new stack.
// Runs in the same in-flight gate as runRecorderSetup so the UI can't kick
// both at once.
export function runDiarizeSetup(): Promise<RecorderSetupResult> {
  return runExclusive('diarize', buildDiarizeVenv);
}

async function buildDiarizeVenv(): Promise<RecorderSetupResult> {
  try {
    pushProgress({ phase: 'starting', line: 'Setting up diarization venv…' });

    const py = findCompatiblePython();
    if (!py) {
      return fail(
        'No compatible Python found. The diarization stack needs Python 3.10–3.13 built\n' +
        'with lzma support (some pyenv builds lack it).\n' +
        'Install via Homebrew:  brew install python@3.12',
      );
    }

    pushProgress({ phase: 'diarize', line: `Using Python: ${py}` });

    // Step 0: pip needs git for the git+ transformers pin. Check before
    // touching the venv, so a missing git can't cost a --clear rebuild.
    pushProgress({ phase: 'diarize', line: '$ git --version' });
    const git = await runStreaming(
      'git',
      ['--version'],
      (line) => pushProgress({ phase: 'diarize', line }),
    );
    if (!git.ok) {
      return fail(
        'git is required: the diarizer installs a pinned Transformers commit straight from GitHub, ' +
        `and \`git --version\` failed (exit ${git.code}).\n` +
        'Install Apple\'s command line tools:  xcode-select --install\n' +
        '(or: brew install git), then re-run Setup.',
      );
    }

    // Step 1: create the venv if missing. Any existing venv that is not
    // ready — built for an older engine (e.g. pyannote), or left behind by
    // a setup that never finished — is wiped and recreated rather than
    // reused, so a broken one can't keep failing the import check.
    const rebuild = fs.existsSync(DIARIZE_VENV) && !diarizeVenvOk();
    if (!fs.existsSync(DIARIZE_VENV_PY) || rebuild) {
      if (rebuild) {
        pushProgress({
          phase: 'diarize',
          line: `Existing venv is not ready (older engine or unfinished setup) — rebuilding ${DIARIZE_VENV} from scratch`,
        });
      }
      const venvArgs = ['-m', 'venv', ...(rebuild ? ['--clear'] : []), DIARIZE_VENV];
      pushProgress({ phase: 'diarize', line: `$ ${py} ${venvArgs.join(' ')}` });
      const venv = await runStreaming(
        py,
        venvArgs,
        (line) => pushProgress({ phase: 'diarize', line }),
      );
      if (!venv.ok) {
        return fail(`venv creation failed (exit ${venv.code})`);
      }
    } else {
      pushProgress({ phase: 'diarize', line: '(venv directory already present)' });
    }

    // Step 2: upgrade pip (keeps install logs short).
    const pip = path.join(DIARIZE_VENV, 'bin', 'pip');
    pushProgress({ phase: 'diarize', line: '$ pip install --upgrade pip' });
    const upgrade = await runStreaming(
      pip,
      ['install', '--upgrade', 'pip'],
      (line) => pushProgress({ phase: 'diarize', line }),
    );
    if (!upgrade.ok) {
      return fail(`pip upgrade failed (exit ${upgrade.code})`);
    }

    // Step 3: install pinned stack. The transformers git clone + torch
    // wheel dominate; the ~379 MB model downloads on first use.
    pushProgress({
      phase: 'diarize',
      line: `$ pip install ${DIARIZE_PINS.join(' ')}`,
    });
    const install = await runStreaming(
      pip,
      ['install', ...DIARIZE_PINS],
      (line) => pushProgress({ phase: 'diarize', line }),
    );
    if (!install.ok) {
      return fail(`transformers/librosa/torch install failed (exit ${install.code})`);
    }

    // Step 4: import smoke test — catches broken wheels before the
    // user's first recording fails halfway through.
    pushProgress({ phase: 'diarize', line: 'verifying Nemotron diarization import…' });
    const smoke = await runStreaming(
      DIARIZE_VENV_PY,
      // librosa.filters (what the feature extractor uses) is imported
      // explicitly: librosa loads it lazily, and it is where a missing
      // _lzma surfaces.
      ['-c', 'import librosa.filters, soundfile, torch, transformers; '
        + 'from transformers import Nemotron3DiarizationForAudioFrameClassification; '
        + 'print("ok", transformers.__version__, torch.__version__)'],
      (line) => pushProgress({ phase: 'diarize', line }),
    );
    if (!smoke.ok) {
      return fail(`Nemotron diarization import failed after install (exit ${smoke.code}). Check the log above.`);
    }

    // Step 5: drop sentinel.
    try {
      fs.writeFileSync(
        path.join(DIARIZE_VENV, '.ycal-diarize-ready'),
        `${new Date().toISOString()}\nPython: ${py}\n${DIARIZE_PINS.join('\n')}\n`,
      );
    } catch (e) {
      return fail(`sentinel write failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    pushProgress({ phase: 'done', line: 'Diarization environment ready.' });
    return { ok: true };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

// Path resolvers for callers (meetRecorder.postProcess passes them as
// env to post-meet.sh so the shell can decide whether to run diarize).
export function getDiarizeVenvPython(): string {
  return DIARIZE_VENV_PY;
}

export function isDiarizeVenvReady(): boolean {
  return diarizeVenvOk();
}
