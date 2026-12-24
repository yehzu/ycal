// Isolated launcher for the real Electron yCal (e2e only).
//
// SAFETY: a production yCal may be running on this Mac. Every launch gets
// BOTH HOME=<root> and --user-data-dir=<root>/Library/Application Support/ycal
// (Electron resolves userData from the real home and ignores $HOME), demo data,
// a dummy OAuth config, storage forced to local, and a debug port that is not
// the dev default. The only process ever killed is the PID spawned here.
'use strict';
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const REAL_HOME = os.userInfo().homedir;
const FORBIDDEN = [
  path.join(REAL_HOME, 'Library/Mobile Documents'),
  path.join(REAL_HOME, 'Library/Application Support/ycal'),
  path.join(REAL_HOME, 'Library/Application Support/yCal'),
];

function loadPuppeteer() {
  const tries = [process.env.PUPPETEER_MODULE, 'puppeteer-core', 'puppeteer'].filter(Boolean);
  for (const t of tries) { try { return require(t); } catch { /* next */ } }
  throw new Error('puppeteer-core not found: `npm i --no-save puppeteer-core` or set PUPPETEER_MODULE=/abs/path/to/puppeteer');
}

const inside = (p, root) => { const r = path.relative(root, p); return r && !r.startsWith('..') && !path.isAbsolute(r); };
function assertSafe(p, root, what) {
  const real = path.resolve(p);
  if (!inside(real, root)) throw new Error(`SAFETY: ${what} ${real} is outside scratch ${root}`);
  for (const f of FORBIDDEN) if (real === f || inside(real, f)) throw new Error(`SAFETY: ${what} ${real} points at the real user's ${f}`);
}

/** Prepare <root>: dummy OAuth config, device.json with local storage. Optional extra files into userData. */
function prepare(root, { fresh = true, seed = {} } = {}) {
  root = path.resolve(root);
  const tmpOk = ['/tmp/', '/private/tmp/', fs.realpathSync(os.tmpdir()) + '/'].some((t) => (root + '/').startsWith(t));
  if (!tmpOk) throw new Error('SAFETY: scratch root must live under /tmp or os.tmpdir(): ' + root);
  if (fresh) fs.rmSync(root, { recursive: true, force: true });
  const userData = path.join(root, 'Library/Application Support/ycal');
  fs.mkdirSync(userData, { recursive: true });
  const sock = path.join(userData, 'cli.sock');
  if (Buffer.byteLength(sock) >= 104) throw new Error(`socket path ${Buffer.byteLength(sock)} bytes ≥ 104: ${sock}`);
  const cfg = path.join(root, 'oauth-client.json');
  fs.writeFileSync(cfg, JSON.stringify({ installed: { client_id: 'e2e-dummy.apps.googleusercontent.com', client_secret: 'dummy', redirect_uris: ['http://127.0.0.1'] } }));
  const devFile = path.join(userData, 'device.json');
  let dev = {}; try { dev = JSON.parse(fs.readFileSync(devFile, 'utf8')); } catch { /* none */ }
  fs.writeFileSync(devFile, JSON.stringify({ ...dev, cloudStorage: 'local' }));
  for (const [name, body] of Object.entries(seed)) fs.writeFileSync(path.join(userData, name), typeof body === 'string' ? body : JSON.stringify(body));
  for (const p of [userData, sock, cfg, devFile]) assertSafe(p, root, 'path');
  return { root, userData, sock, cfg };
}

function electronBin() {
  const bin = require(path.join(REPO, 'node_modules/electron'));
  if (!fs.existsSync(bin)) throw new Error('Electron binary missing — run `node node_modules/electron/install.js`');
  return bin;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Launch; returns { proc, pid, browser, page, logs, kill }. Asserts storage paths via the renderer before returning. */
async function launch(env, { port = 9355, app = REPO } = {}) {
  if (port === 9333) throw new Error('SAFETY: 9333 is reserved');
  const puppeteer = loadPuppeteer();
  const args = [app, `--user-data-dir=${env.userData}`, `--remote-debugging-port=${port}`];
  assertSafe(env.userData, env.root, 'userData');
  const proc = spawn(electronBin(), args, {
    cwd: REPO,
    env: { ...process.env, HOME: env.root, YCAL_DEMO_DATA: '1', YCAL_CONFIG: env.cfg, ELECTRON_ENABLE_LOGGING: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  proc.stdout.on('data', (d) => logs.push(String(d)));
  proc.stderr.on('data', (d) => logs.push(String(d)));
  const pid = proc.pid;
  let dead = false; proc.on('exit', () => { dead = true; });
  const kill = async () => {
    if (dead) return;
    try { process.kill(pid, 'SIGTERM'); } catch { return; }
    for (let i = 0; i < 50 && !dead; i++) await sleep(100);
    if (!dead) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  };
  try {
    let browser;
    for (let i = 0; i < 80 && !browser; i++) {
      if (dead) throw new Error('electron exited early:\n' + logs.join(''));
      try { browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }); } catch { await sleep(250); }
    }
    if (!browser) throw new Error('could not connect to CDP on ' + port);
    let page;
    for (let i = 0; i < 80 && !page; i++) {
      const pages = await browser.pages();
      page = pages.find((p) => !p.url().startsWith('devtools:'));
      if (!page) await sleep(250);
    }
    // safety: the app's own view of storage + the open-file table of OUR pid
    await page.waitForFunction(() => window.ycal && window.ycal.cloudGetStorageInfo, { timeout: 20000 });
    const info = await page.evaluate(() => window.ycal.cloudGetStorageInfo());
    if (info.effective !== 'local') throw new Error('SAFETY: storage is ' + info.effective);
    assertSafe(info.dir, env.root, 'cloud storage dir');
    let lsof = '';
    try { lsof = execFileSync('lsof', ['-p', String(pid), '-Fn'], { encoding: 'utf8' }); } catch { /* lsof may be absent */ }
    for (const f of FORBIDDEN) if (lsof.includes(f)) throw new Error('SAFETY: our PID has a file open under ' + f);
    return { proc, pid, browser, page, logs, kill, storageDir: info.dir };
  } catch (e) { await kill(); throw e; }
}

module.exports = { prepare, launch, assertSafe, loadPuppeteer, REPO, sleep };
