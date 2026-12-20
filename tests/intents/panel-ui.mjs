// The side panel in the REAL renderer (browser harness, fictional data),
// driven by headless Chrome — the behaviour the pure tests can't reach:
//   - review round 2 item 1: after saving a CHANGED goal (Enter) /
//     description (⌘Enter), focus is on the map at ~50 ms and ~650 ms,
//     also with a simulated IPC round trip (?latency=300);
//   - review round 2 item 3: entering history playback makes the panel
//     read-only (the map's onPast(true) report), and back to now + Esc
//     closes it.
// Needs Chrome and puppeteer-core (not a dependency):
//   npm i --no-save puppeteer-core   (or PUPPETEER_MODULE=/abs/path/to/puppeteer-core)
//   CHROME_PATH=…  (default: /Applications/Google Chrome.app/…)
//   npm run test:intents-ui
// Isolated: a temp Chrome profile, the harness's in-memory stub — no app data.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, checker } from './store-harness.mjs';

const T = checker();
const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
const port = 5299;
process.env.HARNESS_PORT = String(port);
const server = await createServer({ configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'error' });
await server.listen();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-panel-ui-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, userDataDir: profile,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  for (const q of ['', '?latency=300']) {
    const p = await browser.newPage(); await p.setViewport({ width: 1600, height: 1000 });
    await p.goto(`http://localhost:${port}/${q}`, { waitUntil: 'networkidle0' }); await sleep(800);
    await p.evaluate(() => [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'intents').click()); await sleep(1200);
    const id = await p.evaluate(() => window.__imap.idByName('Agent pipeline'));
    const r = await p.evaluate((i) => window.__imap.nodeRect(i), id);
    await p.mouse.click(r.x + 20, r.y + r.h / 2); await sleep(300);
    const onMap = () => p.evaluate(() => !!document.activeElement?.classList.contains('imap'));
    const tag = q || '(no latency)';
    await p.evaluate(() => [...document.querySelectorAll('.isp-add')].find((e) => e.textContent === 'Add a goal').click());
    await p.waitForSelector('.isp input.isp-in'); await p.type('.isp input.isp-in', 'First goal'); await p.keyboard.press('Enter');
    await sleep(50); const a50 = await onMap(); await sleep(600);
    T.check(`${tag} new goal + Enter: focus on the map at 50 ms and 650 ms`, a50 && await onMap());
    await p.click('.isp-v.ed'); await p.waitForSelector('.isp input.isp-in'); await p.$eval('.isp input.isp-in', (e) => e.select());
    await p.type('.isp input.isp-in', 'Changed goal'); await p.keyboard.press('Enter');
    await sleep(50); const b50 = await onMap(); await sleep(600);
    T.check(`${tag} CHANGED goal + Enter: focus on the map at 50 ms and 650 ms`, b50 && await onMap());
    await p.evaluate(() => [...document.querySelectorAll('.isp-add')].find((e) => e.textContent === 'Add a description').click());
    await p.waitForSelector('.isp textarea.isp-in'); await p.type('.isp textarea.isp-in', 'A description');
    await p.keyboard.down('Meta'); await p.keyboard.press('Enter'); await p.keyboard.up('Meta');
    await sleep(50); const c50 = await onMap(); await sleep(600);
    T.check(`${tag} description + ⌘Enter: focus on the map at 50 ms and 650 ms`, c50 && await onMap());
    if (!q) {
      await p.evaluate(() => { const m = [...document.querySelectorAll('.imap .tl .mk')]; m[Math.max(0, m.length - 3)].dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
      await sleep(400);
      const ro = await p.evaluate(() => ({ past: window.__imap.isHistory(), chip: /Read-only while viewing history/.test(document.querySelector('.isp')?.innerText ?? ''), edits: document.querySelectorAll('.isp .isp-add, .isp .isp-v.ed').length }));
      T.check('history playback (map reports onPast(true)): panel read-only, no edit affordances', ro.past && ro.chip && ro.edits === 0, ro);
      await p.evaluate(() => document.querySelector('.imap').focus()); await p.keyboard.press('Escape'); await sleep(300);
      T.check('Esc → back to now: panel editable again', await p.evaluate(() => !window.__imap.isHistory() && document.querySelectorAll('.isp .isp-v.ed').length > 0));
      await p.keyboard.press('Escape'); await sleep(300);
      T.check('second Esc closes the panel', !(await p.$('.isp')));
    }
    await p.close();
  }
} finally {
  await browser.close();
  await server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
T.done();
