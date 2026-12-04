// Whether yCal is running when it is needed, and whether asking it a
// question may start it — framework-free, like tests/targets.
//
//   npm run test:launch
//
// Two halves of one complaint ("the app was not running"):
//
//   1. Open at login. The decision is pure (@shared/loginItem); main only
//      feeds it app.isPackaged and what macOS reports. Its way of being
//      wrong is quiet in both directions — an installed app that never
//      registers, or a dev build that registers Electron.app.
//   2. `bin/ycal --no-launch`. Run for real against a throwaway HOME, with
//      the app path and `open` replaced by stand-ins (YCAL_APP_PATH,
//      YCAL_OPEN_BIN), so no case here can start the installed app — and a
//      regression shows up as "the stand-in was called".
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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

// ── 1. Open at login ────────────────────────────────────────────────────
const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/shared/loginItem.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const { resolveOpenAtLogin, loginItemAction } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

check('pref: never chosen, installed app → ON', resolveOpenAtLogin(undefined, true), true);
check('pref: switched off, installed app → OFF', resolveOpenAtLogin(false, true), false);
check('pref: switched on, installed app → ON', resolveOpenAtLogin(true, true), true);
check('pref: never chosen, dev build → OFF', resolveOpenAtLogin(undefined, false), false);
check('pref: "on" in device.json, dev build → still OFF', resolveOpenAtLogin(true, false), false);

const act = (want, registered, isPackaged = true, platform = 'darwin') =>
  loginItemAction({ platform, isPackaged, want, registered });
check('action: wanted, not registered → register', act(true, false), 'register');
check('action: not wanted, registered → unregister', act(false, true), 'unregister');
check('action: wanted and already registered → nothing', act(true, true), 'none');
check('action: not wanted and not registered → nothing', act(false, false), 'none');
check('action: a dev build never registers', act(true, false, false), 'none');
check('action: a dev build never unregisters either', act(false, true, false), 'none');
check('action: not macOS → nothing', act(true, false, true, 'linux'), 'none');

// Where it is wired: only the GUI launch path may touch login items, and
// the preference must stay out of the cloud-synced settings.
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const index = read('src/main/index.ts');
const cliBranch = index.indexOf('if (isCliInvocation(process.argv)) {');
const guiBranch = index.indexOf('} else {', cliBranch);
const syncAt = index.indexOf('syncLoginItemAtLaunch();');
truthy('index.ts: the login item is synced at launch', syncAt > 0);
truthy('index.ts: …in the GUI branch, never in headless --cli mode',
  cliBranch > 0 && guiBranch > cliBranch && syncAt > guiBranch
  && !index.slice(cliBranch, guiBranch).includes('LoginItem'));
const mainDir = path.join(ROOT, 'src/main');
const callers = fs.readdirSync(mainDir, { recursive: true })
  .filter((f) => typeof f === 'string' && f.endsWith('.ts'))
  .filter((f) => /setLoginItemSettings\(/.test(fs.readFileSync(path.join(mainDir, f), 'utf8')));
check('setLoginItemSettings is called from loginItem.ts only', callers, ['loginItem.ts']);
truthy('the preference lives in device.json (per-Mac)…', /openAtLogin\?: boolean;/.test(read('src/main/device.ts')));
truthy('…and not in the synced settings.json',
  !/openAtLogin/.test(read('src/main/settings.ts')) && !/openAtLogin/.test(read('src/main/configKeys.ts')));
truthy('loginItem.ts refuses to act outside an installed macOS build',
  /return process\.platform === 'darwin' && app\.isPackaged;/.test(read('src/main/loginItem.ts')));

// ── 2. bin/ycal --no-launch ─────────────────────────────────────────────
// /tmp, not os.tmpdir(): the socket path must fit macOS's 104-byte sun_path.
const SCRATCH = fs.mkdtempSync('/tmp/yc-');
// The project is "type": "module" and bin/ycal is CommonJS, so it only
// runs from a .cjs copy (or the packaged install).
const CLIENT = path.join(SCRATCH, 'ycal.cjs');
fs.copyFileSync(path.join(ROOT, 'bin/ycal'), CLIENT);

// What stands in for yCal: accepts one request on the socket, records the
// args it was sent, answers, exits. Also exits by itself after 20 s.
const SERVER = path.join(SCRATCH, 'fake-ycal.cjs');
fs.writeFileSync(SERVER, `
const net = require('node:net'); const fs = require('node:fs'); const path = require('node:path');
const [sock, log] = process.argv.slice(2);
fs.mkdirSync(path.dirname(sock), { recursive: true });
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer({ allowHalfOpen: true }, (c) => {
  let buf = ''; c.setEncoding('utf8');
  c.on('data', (d) => { buf += d; });
  c.on('end', () => {
    fs.appendFileSync(log, buf + '\\n');
    c.end(JSON.stringify({ stdout: 'from fake yCal\\n', stderr: '', code: 0 }));
    server.close(() => process.exit(0));
  });
});
server.listen(sock);
setTimeout(() => process.exit(0), 20000);
`);

let n = 0;
function scenario({ installed = true } = {}) {
  const dir = path.join(SCRATCH, `s${++n}`);
  const home = path.join(dir, 'h');
  const sock = path.join(home, 'Library/Application Support/ycal/cli.sock');
  const app = path.join(dir, 'yCal.app');
  if (installed) {
    fs.mkdirSync(path.join(app, 'Contents/MacOS'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents/MacOS/yCal'), '');
  }
  fs.mkdirSync(home, { recursive: true });
  const openLog = path.join(dir, 'open.log');
  const reqLog = path.join(dir, 'requests.log');
  // What stands in for /usr/bin/open: note the call, then "launch" yCal.
  const open = path.join(dir, 'open');
  fs.writeFileSync(open,
    `#!/bin/bash\necho "$@" >> "${openLog}"\nnohup "${process.execPath}" "${SERVER}" "${sock}" "${reqLog}" >/dev/null 2>&1 &\n`,
    { mode: 0o755 });
  const lines = (f) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
  return {
    sock, reqLog,
    run(argv, env = {}) {
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [CLIENT, ...argv], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, YCAL_APP_PATH: app, YCAL_OPEN_BIN: open, ...env },
        timeout: 40_000,
      });
      return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ms: Date.now() - t0 };
    },
    opened: () => lines(openLog),
    requests: () => lines(reqLog).map((l) => JSON.parse(l).args),
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

{
  const s = scenario();
  const r = s.run(['--no-launch', 'today']);
  check('--no-launch, yCal not running: exit 3', r.code, 3);
  check('…nothing was launched', s.opened(), []);
  truthy('…stderr says it is not running and names the flag',
    /yCal is not running/.test(r.stderr) && /--no-launch/.test(r.stderr), r.stderr);
  truthy('…and which command was not run', /`ycal today`/.test(r.stderr), r.stderr);
  check('…stdout stays empty, so a pipe gets nothing rather than garbage', r.stdout, '');
  truthy('…and it fails fast, not after the 15 s launch wait', r.ms < 5_000, `took ${r.ms} ms`);
}
{
  const s = scenario();
  const r = s.run(['events', '--from', 'today', '--no-launch']);
  check('--no-launch after the command: exit 3', r.code, 3);
  check('…nothing was launched', s.opened(), []);
}
{
  const s = scenario();
  const r = s.run(['next'], { YCAL_NO_LAUNCH: '1' });
  check('YCAL_NO_LAUNCH=1, yCal not running: exit 3', r.code, 3);
  check('…nothing was launched', s.opened(), []);
  truthy('…stderr names the variable, not a flag nobody typed',
    /YCAL_NO_LAUNCH says/.test(r.stderr) && !/--no-launch says/.test(r.stderr), r.stderr);
}
{
  const s = scenario({ installed: false });
  const r = s.run(['--no-launch', 'today']);
  check('--no-launch with yCal not even installed: still exit 3, not 2', r.code, 3);
  const r2 = s.run(['today']);
  check('control — without the flag, not installed is exit 2 as before', r2.code, 2);
  check('…and neither launched anything', s.opened(), []);
}
{
  // Control: without the flag the client still launches yCal and gets its
  // answer. If this stopped working, every case above would pass vacuously.
  const s = scenario();
  const r = s.run(['today', '--format', 'json']);
  check('control — no flag, yCal not running: launched and answered, exit 0', r.code, 0);
  check('…`open` was called once, in the background, for the app', s.opened().length, 1);
  truthy('…with -g -a <app>', /^-g -a .*yCal\.app$/.test(s.opened()[0] ?? ''), s.opened()[0]);
  check('…stdout is the app\'s answer', r.stdout, 'from fake yCal\n');
  check('…and the app got the args as typed', s.requests(), [['today', '--format', 'json']]);
}
{
  const s = scenario();
  const r = s.run(['today'], { YCAL_NO_LAUNCH: '0' });
  check('YCAL_NO_LAUNCH=0 is off: launched and answered', [r.code, s.opened().length], [0, 1]);
}
{
  // yCal already running: the flag changes nothing, and is not passed on.
  const s = scenario();
  const server = spawn(process.execPath, [SERVER, s.sock, s.reqLog], { stdio: 'ignore' });
  for (let i = 0; i < 50 && !fs.existsSync(s.sock); i++) await sleep(100);
  const r = s.run(['--no-launch', 'today', '--format', 'json']);
  check('--no-launch, yCal running: answered normally, exit 0', [r.code, r.stdout], [0, 'from fake yCal\n']);
  check('…the flag is stripped before the request — placed first, it would otherwise swallow the command',
    s.requests(), [['today', '--format', 'json']]);
  check('…and nothing was launched', s.opened(), []);
  server.kill();
}

try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
