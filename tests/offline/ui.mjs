// The same question as check.mjs, asked of what the user sees: the real
// renderer (tools/ui-harness) in headless Chrome, its calendar calls answered
// by the real src/main/calendar.ts, which talks to the fake Google.
//
//   PUPPETEER_MODULE=/abs/path/to/puppeteer-core npm run test:offline-ui
//
// Needs Chrome + puppeteer-core, like test:intents-ui.
// YCAL_OFFLINE_SHOTS=<dir> also saves a screenshot of every scenario.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { ACCOUNTS, ROOT, buildMain, launch, newMac, settled, sleep, startGoogle } from './backend.mjs';

const PORT = Number(process.env.OFFLINE_UI_PORT || 5207);
const SHOTS = process.env.YCAL_OFFLINE_SHOTS;
let pass = 0;
let fail = 0;
const truthy = (name, cond, detail = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `\n       ${detail}`}`);
};
console.error = () => {}; console.warn = () => {};

const G = await startGoogle();
const bundle = await buildMain();
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
process.env.HARNESS_PORT = String(PORT);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-offline-ui-'));
// Its own dependency cache: two runs sharing one leave each other's page blank.
const server = await createServer({
  configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'silent', cacheDir: path.join(profile, 'vite'),
});
await server.listen();
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, userDataDir: profile,
});

const ui = {
  accountsActive: Object.fromEntries(ACCOUNTS.map((a) => [a.id, true])),
  calVisible: Object.fromEntries(G.data.calendars.map((c) => [`${c.accountId}|${c.id}`, true])),
  calRoles: { 'home-acct|holidays': 'holiday' },
};

let knownDelay = 0;      // how long main takes to answer `cachedOnly`
/** Open yCal on `mac`. online=false: macOS says there is no network. */
async function open(mac, { online = true } = {}) {
  const main = await launch(mac, bundle);
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 860 });
  await page.exposeFunction('__ycalBackend', async (method, req) => {
    if (method === 'ui') return ui;
    if (method === 'setUiSettings') return null;
    if (method === 'listAccounts') return main.listAccountSummaries();
    // As in src/main/index.ts.
    try {
      if (method === 'listCalendars') return { ok: true, calendars: await main.listAllCalendars({ keep: 'events' }) };
      if (req.cachedOnly && knownDelay) await sleep(knownDelay);
      return { ok: true, ...(await main.listEvents(req, { keep: 'events' })) };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  await page.evaluateOnNewDocument((on) => {
    window.__online = on;
    Object.defineProperty(Navigator.prototype, 'onLine', { get: () => window.__online });
  }, online);
  await page.goto(`http://localhost:${PORT}/?intents=empty`, { waitUntil: 'load' });
  await page.waitForSelector('.b-seg');
  await page.evaluate(() => [...document.querySelectorAll('.b-seg button')].find((b) => /^month$/i.test(b.textContent.trim())).click());
  return page;
}
const setOnline = (page, on) => page.evaluate((v) => { window.__online = v; window.dispatchEvent(new Event(v ? 'online' : 'offline')); }, on);
const text = (page) => page.evaluate(() => document.querySelector('.desktop').innerText);
// Neither has a meeting note, whose title would be on screen anyway.
const WORK = 'Agent pipeline design review';
const HOME = 'Gym';
/** Waits up to `ms` for every title; answers the ones still missing. */
async function missing(page, titles, ms = 4000) {
  const end = performance.now() + ms;
  for (;;) {
    const t = await text(page);
    const left = titles.filter((x) => !t.includes(x));
    if (left.length === 0 || performance.now() > end) return left;
    await sleep(50);
  }
}
const shown = async (name, page, titles, ms) => {
  const left = await missing(page, titles, ms);
  truthy(name, left.length === 0, `not on screen: ${left.join(', ')}`);
};
const shot = async (page, name) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
const unread = (page) => page.evaluate(() => [document.querySelectorAll('.month-cell.unread, .tv-col.unread').length, document.querySelectorAll('.month-cell, .tv-col').length]);
const show = (page, view) => page.evaluate((v) => [...document.querySelectorAll('.b-seg button')].find((b) => b.textContent.trim().toLowerCase() === v).click(), view);
const dot = (page) => page.$eval('.b-sync', (e) => e.dataset.tip);
const page6 = async (page, label) => {
  for (let i = 0; i < 6; i++) await page.evaluate((l) => document.querySelector(`[aria-label="${l}"]`).click(), label);
};
const add = (id, summary, y, m, d) => {
  const at = (h) => ({ dateTime: new Date(y, m - 1, d, h).toISOString() });
  G.data.events.push({ calendarId: 'work', id, summary, status: 'confirmed', start: at(9), end: at(10) });
};
async function syncedMac() {
  G.set('ok');
  const mac = newMac(G.base);
  const page = await open(mac);
  await shown('synced: both accounts on screen', page, [WORK, HOME]);
  await settled();
  return { mac, page };
}

try {
  {
    // The first load bundles the dependencies and may reload the page.
    const page = await open(newMac(G.base));
    await sleep(2000);
    await page.close();
  }
  {
    const { mac, page: first } = await syncedMac();
    await shot(first, '0-online');
    await first.close();
    G.set('reset');
    const page = await open(mac, { online: false });
    await shown('opened without network: last events on screen', page, [WORK, HOME]);
    truthy('opened without network: says so, and how old they are', /Offline · events from \d/.test(await text(page)));
    await shot(page, '1-opened-without-network');
    add('late', 'Added while offline', 2026, 12, 23);
    G.set('ok');
    await setOnline(page, true);
    await shown('network back: updated by itself', page, ['Added while offline', WORK, HOME]);
    truthy('network back: no longer says offline', !/Offline ·/.test(await text(page)) && /^Synced/.test(await dot(page)), await dot(page));
    await page.close();
  }
  {
    // Only the menu bar ever ran here: it read a few days of December.
    G.set('ok');
    const mac = newMac(G.base);
    const main = await launch(mac, bundle);
    await main.listEvents({ timeMin: new Date(2026, 11, 14).toISOString(), timeMax: new Date(2026, 11, 19).toISOString() }, { keep: 'events' });
    await settled();
    G.set('reset');
    const page = await open(mac, { online: false });
    await shown('opened offline, a few days known: they show', page, [HOME]);
    await sleep(1500);
    const [n, all] = await unread(page);
    truthy('… and only the others are shaded', all === 35 && n === 30 && /events from [^,]+, shaded days never synced/.test(await text(page)), `${n} of ${all}; ${(await text(page)).match(/Offline.*/)?.[0]}`);
    await shot(page, '6-a-few-days-known');
    await show(page, 'week');
    await sleep(1500);
    truthy('… in the week view too: Sunday and Saturday', (await unread(page)).join() === '2,7', (await unread(page)).join());
    await shot(page, '7-a-few-days-known-week');
    await page.close();
  }
  for (const [name, rule, want] of [
    ['one calendar was never read here', (q) => (q.calendarId === 'family' ? 503 : 'ok'), /Offline · events from [^·]+ · Family never synced/],
    ['one account was never reached here', (q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'), /Offline · events from [^·]+ · home@example\.com never synced/],
  ]) {
    G.set(rule);
    const mac = newMac(G.base);
    const first = await open(mac);
    await first.waitForSelector('.b-banner', { timeout: 6000 }).catch(() => {});
    await settled();
    await first.close();
    G.set('reset');
    const page = await open(mac, { online: false });
    await shown(`opened offline, ${name}: the others show`, page, [WORK]);
    await sleep(1000);
    truthy('… and it is named as missing, without shading the days', want.test(await text(page)) && (await unread(page))[0] === 0, (await text(page)).match(/Offline.*/)?.[0]);
    if (name.includes('calendar')) await shot(page, '8-one-calendar-never-read');
    await page.close();
  }
  {
    const { mac, page: first } = await syncedMac();
    await first.close();
    G.set('hang');
    const page = await open(mac);
    await shown('opened on a dead network: last events at once, not after the timeouts', page, [WORK, HOME], 300);
    await page.waitForSelector('.b-banner', { timeout: 8000 }).catch(() => {});
    await shown('… and still there once it has failed', page, [WORK, HOME], 0);
    truthy('… with the banner saying what they are', /couldn't sync\. Showing events from \d/.test(await text(page)), (await text(page)).slice(0, 300));
    await shot(page, '2-opened-on-a-dead-network');
    G.set('ok');
    await page.evaluate(() => document.querySelector('.b-banner-btn')?.click());
    await page.waitForFunction(() => !document.querySelector('.b-banner'), { timeout: 8000 }).catch(() => {});
    truthy('Retry on a working network: clean', !(await page.$('.b-banner')) && (await missing(page, [WORK, HOME])).length === 0);
    await page.close();
  }
  {
    const { mac, page: first } = await syncedMac();
    await first.close();
    G.set((q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'));
    const page = await open(mac);
    await page.waitForSelector('.b-banner', { timeout: 6000 }).catch(() => {});
    await sleep(300);
    await shown('one account unreachable: nothing goes missing', page, [WORK, HOME], 0);
    truthy('one account unreachable: the banner names it', (await text(page)).includes('home@example.com'));
    await shot(page, '3-one-account-unreachable');
    await page.close();
  }
  {
    // A refresh under way on a slow network while the user pages ahead.
    add('june', 'June planning', 2027, 6, 9);
    const { page } = await syncedMac();
    G.set({ delay: 250 });
    await setOnline(page, true);                       // any refresh
    await sleep(30);
    await page6(page, 'Next month');
    await shown('paged ahead during a slow refresh: that month arrives', page, ['June planning'], 5000);
    await shot(page, '4-paged-ahead-during-a-slow-refresh');
    await page6(page, 'Previous month');
    await shown('and back again: December is there', page, [WORK, HOME], 5000);
    await page.close();
  }
  {
    // One month queued behind a slow refresh, then on to another, whose known
    // events are still being read when that refresh ends.
    add('far', 'Far planning', 2027, 12, 8);
    const { page } = await syncedMac();
    G.set({ delay: 300 });
    await setOnline(page, true);
    await sleep(30);
    await page6(page, 'Next month');
    await sleep(50);
    knownDelay = 700;
    await page6(page, 'Next month');
    await shown('paged on while another month was queued: the last one wins', page, ['December 2027', 'Far planning'], 5000);
    knownDelay = 0;
    await page.close();
  }
  {
    // In both December's window and June's, so June has something to show offline.
    add('april', 'April review', 2027, 4, 6);
    const { page } = await syncedMac();
    G.set('reset');
    await setOnline(page, true);
    await page.waitForSelector('.b-banner', { timeout: 6000 }).catch(() => {});
    await shown('refresh fails while open: events stay', page, [WORK, HOME], 0);
    await setOnline(page, false);
    await page6(page, 'Next month');
    await shown('offline, paged ahead: what is known of that month', page, ['June 2027'], 1000);
    await sleep(1500);
    const [n, all] = await unread(page);
    truthy('offline, a month never read: every day is shaded, and it says so', n === all && n >= 28 && /these days were never synced/.test(await text(page)), `${n} of ${all}`);
    await shot(page, '5-a-month-never-read');
    await page6(page, 'Previous month');
    await shown('offline, and back again: December is still there', page, [WORK, HOME], 1000);
    truthy('offline, a month read in full: no day is shaded', (await unread(page))[0] === 0 && !/never synced/.test(await text(page)));
    truthy('refresh fails while open: the dot is red', (await page.$eval('.b-sync', (e) => e.dataset.state)) === 'error');
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
  G.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
