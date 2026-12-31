// The same questions as check.mjs, asked of the screen: the real renderer in
// headless Chrome, its calendar calls answered by the real calendar.ts and
// calendarWrite.ts, which talk to the fake Google. And: with the setting off,
// the window is 0.8.80's, element for element.
//
//   PUPPETEER_MODULE=/abs/path/to/puppeteer-core npm run test:calendar-write-ui
//
// Needs Chrome + puppeteer-core, and the git history (v0.8.80).
// YCAL_WRITE_SHOTS=<dir> also saves screenshots.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ACCOUNTS, ROOT, launch, newMac, sleep } from '../offline/backend.mjs';
import { SCOPE, WORK, buildWriter, writableGoogle } from './google.mjs';

const SHOTS = process.env.YCAL_WRITE_SHOTS;
let pass = 0;
let fail = 0;
const truthy = (name, cond, detail = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `\n       ${detail}`}`);
};
const check = (name, got, want) => truthy(name, JSON.stringify(got) === JSON.stringify(want), `got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
console.error = () => {}; console.warn = () => {};

const bundle = await buildWriter();
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-write-ui-')));
const old = path.join(tmp, 'v0.8.80');
fs.mkdirSync(old);
execFileSync('sh', ['-c', 'git archive v0.8.80 | tar -x -C "$0"', old], { cwd: ROOT });
// The same demo data on both sides: what is compared is the window, not the example names.
fs.copyFileSync(path.join(ROOT, 'tools/ui-harness/demo-intents.mjs'), path.join(old, 'tools/ui-harness/demo-intents.mjs'));
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(old, 'node_modules'));
async function serve(root, port) {
  process.env.HARNESS_PORT = String(port);
  const s = await createServer({
    configFile: path.join(root, 'tools/ui-harness/vite.config.mjs'), logLevel: 'silent', cacheDir: path.join(tmp, `vite-${port}`),
    server: { fs: { allow: [root, ROOT] } },
  });
  await s.listen();
  return s;
}
const PORT = Number(process.env.WRITE_UI_PORT || 5211);
const servers = [await serve(ROOT, PORT), await serve(old, PORT + 1)];
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, userDataDir: path.join(tmp, 'chrome') });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const today = new Date(Date.now()); today.setHours(0, 0, 0, 0);
const at = (days, h) => today.getTime() + days * DAY + h * HOUR;

let launching = Promise.resolve();
/** A window of its own: its own Google, Mac and browser session. */
async function open({ write = { enabled: true }, port = PORT, scopes = () => [SCOPE], seed = () => {}, before = () => {} } = {}) {
  const G = await writableGoogle();
  seed(G);
  // One launch at a time: a main side takes its Mac from a global while it loads.
  let mac;
  const main = await (launching = launching.then(async () => { const m = await launch({ ...newMac(G.base), write, scopes }, bundle); mac = globalThis.__offline; return m; }));
  await before(main, G);
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewport({ width: 1280, height: 860 });
  const calls = [];
  await page.exposeFunction('__ycalBackend', async (method, req) => {
    calls.push(method);
    if (method === 'ui') {
      return {
        accountsActive: Object.fromEntries(ACCOUNTS.map((a) => [a.id, true])),
        calVisible: Object.fromEntries(G.data.calendars.map((c) => [`${c.accountId}|${c.id}`, true])),
        calRoles: { 'home-acct|holidays': 'holiday' }, ...(write ? { calendarWrite: write } : {}),
      };
    }
    if (method === 'setUiSettings') { if (req.calendarWrite) mac.write = req.calendarWrite; return null; }
    if (method === 'listAccounts') return main.listAccountSummaries();
    if (method === 'calendarWriteStatus') return main.calendarWriteStatus();
    if (method === 'calendarReply') return main.sendReply(req);
    if (method === 'calendarFollowing') return main.planFollowing(req);
    if (method === 'calendarRepliesMissed') return main.missedReplies();
    if (method === 'calendarCreate') return main.createCalendarEvent(req);
    if (method === 'calendarEdit') return main.editCalendarEvent(req);
    if (method === 'calendarGuests') return main.guestSuggestions(main.ownEventsKept(), ACCOUNTS.map((a) => a.email), new Map(), Date.now());
    try {
      if (method === 'listCalendars') return { ok: true, calendars: await main.listAllCalendars({ keep: 'events' }) };
      return { ok: true, ...(await main.listEvents(req, { keep: 'events' })) };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  await page.goto(`http://localhost:${port}/?intents=empty`, { waitUntil: 'load' });
  await page.waitForSelector('.b-seg', { timeout: 20_000 });
  const ui = {
    G, page, errors, calls, ctx, main,
    click: (text, sel = 'button') => page.evaluate((t, s) => { const b = [...document.querySelectorAll(s)].find((x) => x.textContent.trim() === t && !x.disabled); b?.click(); return !!b; }, text, sel),
    /** Pressed, and what is on screen right after: read in the page, so a busy machine can't be too late. */
    right: (text, sel, look) => page.evaluate(async (t, s, f) => { [...document.querySelectorAll(s)].find((x) => x.textContent.trim() === t && !x.disabled).click(); await new Promise((r) => requestAnimationFrame(() => setTimeout(r))); return (0, eval)(`(${f})`)(); }, text, sel, look.toString()),
    text: (sel) => page.evaluate((s) => document.querySelector(s)?.innerText.replace(/\s+/g, ' ').trim() ?? null, sel),
    all: (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((x) => x.innerText.replace(/\s+/g, ' ').trim()), sel),
    until: (fn, ...a) => page.waitForFunction(fn, { timeout: 9_000, polling: 40 }, ...a).then(() => true, () => false),
    shot: async (n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${n}.png`) }); } },
    event: async (title) => { await page.waitForFunction((t) => document.querySelector(`.tv-event[title="${t}"]`), { timeout: 9_000 }, title); await page.evaluate((t) => document.querySelector(`.tv-event[title="${t}"]`).click(), title); await page.waitForSelector('.b-pop'); },
    toast: () => page.waitForSelector('.wr-toast', { timeout: 9_000 }).then(() => ui.text('.wr-toast'), () => null),
    chosen: (at = '.b-pop') => page.evaluate((s) => document.querySelector(`${s} .wr-scope [aria-pressed=true]`)?.textContent ?? null, at),
    says: async (at = '.b-pop') => { await page.waitForFunction((s) => { const x = document.querySelector(`${s} .wr-scope > :not([aria-label])`); return x && !/Looking/.test(x.innerText); }, { timeout: 9_000, polling: 40 }, at).catch(() => {}); return ui.text(`${at} .wr-scope > :not([aria-label])`); },
    pressed: () => page.evaluate(() => document.querySelector('.wr-btns [aria-pressed=true]')?.textContent ?? null),
  };
  await ui.click('week', '.b-seg button');
  await page.waitForSelector('.tv-event', { timeout: 9_000 }).catch(() => {});
  return ui;
}
const PATCHES = (G) => G.writes.filter((x) => x.method === 'PATCH');

/** What is on screen, without the parts that are the clock's. */
const markup = (page) => page.evaluate(() => {
  const d = document.querySelector('.desktop').cloneNode(true);
  for (const x of d.querySelectorAll('.b-nowl, .now-line')) x.remove();
  for (const x of d.querySelectorAll('.b-sync')) { x.removeAttribute('data-tip'); x.removeAttribute('aria-label'); }
  return d.outerHTML.replace(/top: [\d.]+px; left: [\d.]+px/g, '');
});

const scenarios = {
  async off() {
    const seed = (G) => { G.invite('a', 'Board review', at(0, 13)); G.weekly('s', 'Weekly sync', at(0, 15), 4); };
    const [now, then] = await Promise.all([open({ write: null, seed }), open({ write: null, seed, port: PORT + 1 })]);
    for (const v of ['week', 'day', 'month']) {
      for (const u of [now, then]) { await u.click(v, '.b-seg button'); await sleep(250); }
      const [a, b] = [await markup(now.page), await markup(then.page)];
      truthy(`off: the ${v} view is 0.8.80's, element for element`, a === b && a.length > 10_000, `${a.length} / ${b.length}, first difference: ${a.slice([...a].findIndex((c, i) => c !== b[i]) - 60).slice(0, 160)}`);
    }
    for (const u of [now, then]) { await u.click('week', '.b-seg button'); await u.event('Board review'); await sleep(500); }
    const [a, b] = [await markup(now.page), await markup(then.page)];
    truthy('off: so is an invitation’s popover, answer shown and not changeable', a === b && /Needs response/.test(a));
    await now.page.keyboard.press('Escape');
    const col = await now.page.$('.tv-col');
    const box = await col.boundingBox();
    await now.page.mouse.move(box.x + 20, 700); await now.page.mouse.down(); await now.page.mouse.move(box.x + 20, 760, { steps: 5 }); await now.page.mouse.up();
    await sleep(200);
    check('off: dragging on the grid does nothing, and main is never asked', [await now.page.$$eval('[class*="wr-"]', (x) => x.length), now.calls.filter((c) => /^calendar/.test(c)), now.G.writes.length], [0, [], 0]);
    check('off: no errors', [now.errors, then.errors], [[], []]);
  },

  async reply() {
    const u = await open({ seed: (G) => G.invite('a', 'Board review', at(0, 13)) });
    await u.event('Board review');
    check('reply: three buttons, none chosen', [await u.all('.wr-btns button'), await u.pressed()], [['Yes', 'Maybe', 'No'], null]);
    const now = () => u.page.evaluate(() => [document.querySelector('.wr-btns [aria-pressed=true]')?.textContent ?? null, document.querySelectorAll('.tv-event.rsvp-needsaction[title="Board review"]').length, document.querySelectorAll('.wr-ir').length]);
    u.G.set((q) => (q.method === 'PATCH' ? { delay: 300 } : 'ok'));
    await u.click('Yes', '.wr-btns button');
    await sleep(60);
    check('reply: shown everywhere at once: button, calendar, left column', await now(), ['Yes', 0, 0]);
    check('reply: … not yet called sent, and nothing to undo', [u.G.mine('a').responseStatus, await u.page.$('.wr-toast'), await u.click('Undo')], ['needsAction', null, false]);
    check('reply: then says it was sent', await u.toast(), 'Replied Yes · Board review');
    check('reply: shown, and kept at Google', [await u.pressed(), u.G.mine('a').responseStatus, u.G.writes.length], ['Yes', 'accepted', 1]);
    await sleep(700);
    check('reply: still shown after the refresh', [await u.pressed(), await u.page.$$eval('.tv-event.rsvp-needsaction[title="Board review"]', (x) => x.length)], ['Yes', 0]);
    await u.shot('1-replied');
    check('reply: no errors', u.errors, []);
  },

  async changedMind() {
    const u = await open({ seed: (G) => { G.invite('a', 'Board review', at(0, 13), 'tentative'); } });
    await u.event('Board review');
    await u.click('Maybe', '.wr-btns button');
    await sleep(500);
    check('the answer it already has: nothing is sent, nothing is said', [await u.page.$('.wr-toast'), await u.pressed(), u.G.writes.length], [null, 'Maybe', 0]);
    // One is on its way, slowly, when another is given.
    let n = 0;
    u.G.set((q) => (q.method === 'PATCH' && ++n === 1 ? { delay: 300 } : 'ok'));
    await u.click('Yes', '.wr-btns button');
    await sleep(80);
    await u.click('No', '.wr-btns button');
    const seen = [];
    for (let k = 0; k < 20; k++) { seen.push(await u.pressed()); await sleep(80); }
    check('another answer while the first is on its way: shown, and stays when the first arrives', [[...new Set(seen)], await u.page.$('.wr-err')], [['No'], null]);
    check('… and Google ends with the last one', [u.G.writes.map((w) => w.body.attendees[0].responseStatus), u.G.mine('a').responseStatus], [['accepted', 'declined'], 'declined']);
    check('changed mind: no errors', u.errors, []);
  },

  async rolledBack() {
    const u = await open({ seed: (G) => { G.invite('a', 'Board review', at(0, 13), 'tentative'); } });
    await u.event('Board review');
    u.G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden', delay: 250 } : 'ok'));
    await u.click('No', '.wr-btns button');
    await sleep(80);
    check('on its way: still shown, not yet called sent', [await u.pressed(), await u.page.$('.wr-toast')], ['No', null]);
    await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
    check('refused: back to what Google has, and said', [await u.pressed(), await u.page.$$eval('.tv-event.rsvp-tentative[title="Board review"]', (x) => x.length), /^Not sent\..*Your reply is still Maybe\./.test(await u.text('.b-pop .wr-err')), await u.page.$('.wr-toast')], ['Maybe', 1, true, null]);
    await sleep(4500);
    check('… and it stays until it is dealt with', !!(await u.page.$('.b-pop .wr-err')), true);
    u.G.set('ok');
    await u.click('Try again', '.b-pop .wr-err button');
    await sleep(40);
    check('try again: shown at once again', await u.pressed(), 'No');
    await u.toast();
    check('… sent, and the complaint is gone', [u.G.mine('a').responseStatus, await u.pressed(), await u.page.$('.wr-err')], ['declined', 'No', null]);
  },

  async missed() {
    const event = { id: 'a', accountId: 'work-acct', calendarId: WORK, title: 'Board review', start: new Date(at(0, 13)).toISOString(), end: new Date(at(0, 14)).toISOString(), rsvp: 'tentative' };
    const u = await open({
      seed: (G) => G.invite('a', 'Board review', at(0, 13), 'tentative'),
      before: async (main, G) => { G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok')); await main.sendReply({ accountId: 'work-acct', eventId: 'a', answer: 'declined', event }, false); G.set('ok'); },
    });
    await u.page.waitForSelector('.wr-ir .wr-err', { timeout: 9000 }).catch(() => {});
    check('failed while no window was open: the next one says so', /^Not sent\..*Your reply is still Maybe\./.test(await u.text('.wr-ir .wr-err')), true);
    await u.click('Try again', '.wr-ir button');
    await u.toast();
    check('… and it can be sent from there', u.G.mine('a').responseStatus, 'declined');
    // This window is open already when an earlier window's reply fails.
    u.main.onReplies({ sent: () => {}, unheard: () => {}, missed: () => { void u.page.evaluate(() => window.dispatchEvent(new Event('ycal-reply-missed'))); } });
    u.G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok'));
    void u.main.sendReply({ accountId: 'work-acct', eventId: 'a', answer: 'accepted', event: { ...event, rsvp: 'declined' } }, false);
    await u.page.waitForSelector('.wr-ir .wr-err', { timeout: 9000 }).catch(() => {});
    check('failed after this window opened, unheard: it says so by itself', /^Not sent\..*Your reply is still No\./.test(await u.text('.wr-ir .wr-err')), true);
  },

  async note() {
    const u = await open({ seed: (G) => G.invite('a', 'Board review', at(0, 13)) });
    await u.event('Board review');
    const offered = () => u.all('.b-pop .wr-series button');
    check('note: not offered before an answer', await offered(), []);
    await u.click('Yes', '.wr-btns button');
    await u.toast();
    check('note: nor after a Yes', await offered(), []);
    await u.click('No', '.wr-btns button');
    await u.until(() => /Replied No/.test(document.querySelector('.wr-toast')?.innerText));
    check('note: offered after a No', await offered(), ['Add a note']);
    await u.shot('2-note-offered');
    await u.click('Add a note', '.b-pop button');
    await u.page.waitForSelector('.wr-note input');
    await u.page.keyboard.type('On leave, sorry');
    check('note: its keys do nothing else, and nothing is sent yet', [u.G.writes.length, await u.page.$eval('.b-seg .on', (e) => e.textContent), !!(await u.page.$('.b-pop'))], [2, 'week', true]);
    await u.shot('2-note');
    await u.page.keyboard.press('Enter');
    await u.until(() => /Note sent/.test(document.querySelector('.wr-toast')?.innerText));
    check('note: sent with the same answer', [await u.text('.wr-toast'), u.G.mine('a').responseStatus, u.G.mine('a').comment, u.G.writes.length], ['Note sent with No · Board review', 'declined', 'On leave, sorry', 3]);
    check('note: the field is gone, another can be added', [await u.page.$('.wr-note'), await offered()], [null, ['Add a note']]);
    await u.click('Add a note', '.b-pop button');
    await u.page.waitForSelector('.wr-note input');
    await u.page.keyboard.type('x');
    await u.page.keyboard.press('Escape');
    await sleep(100);
    check('note: Esc puts away the field only, sending nothing', [await u.page.$('.wr-note'), !!(await u.page.$('.b-pop')), u.G.writes.length], [null, true, 3]);
    u.G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok'));
    await u.click('Add a note', '.b-pop button');
    await u.page.waitForSelector('.wr-note input');
    await u.page.keyboard.type('Second');
    await u.click('Send', '.wr-note button');
    await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
    check('note: refused, said so, the answer stands', [/^Not sent\..*Your reply is still No\./.test(await u.text('.b-pop .wr-err')), await u.pressed()], [true, 'No']);
    u.G.set('ok');
    await u.click('Try again', '.b-pop .wr-err button');
    await u.until(() => !document.querySelector('.wr-err') && /Note sent/.test(document.querySelector('.wr-toast')?.innerText));
    check('note: tried again, with its words', u.G.mine('a').comment, 'Second');
    check('note: no errors', u.errors, []);
  },

  async series() {
    const u = await open({ seed: (G) => { G.weekly('s', 'Weekly sync', at(1, 13), 5); for (const e of G.data.events) if (e.recurringEventId === 's') e.htmlLink = `https://www.google.com/calendar/event?eid=${e.id}`; } });
    await u.event('Weekly sync');
    check('series: this date or the ones after it too, this date unless asked', [await u.all('.b-pop .wr-scope button'), await u.chosen()], [['This event', 'This and following'], 'This event']);
    check('… and nothing was asked of Google for it', u.calls.includes('calendarFollowing'), false);
    await u.shot('3-this-date');
    await u.click('Maybe', '.wr-btns button');
    check('series: says it is this date', await u.toast(), 'Replied Maybe · Weekly sync · this date');
    check('series: only that date', [u.G.data.events.filter((e) => e.recurringEventId === 's').map((e) => u.G.mine(e.id).responseStatus), u.G.writes.map((x) => x.eventId)], [['tentative', ...Array(4).fill('needsAction')], ['s_0']]);
    check('series: no errors', u.errors, []);
  },

  async following() {
    const link = 'https://www.google.com/calendar/event?eid=x';
    const u = await open({ seed: (G) => {
      G.weekly('s', 'Weekly sync', at(-6, 13), 8, (k) => (k === 0 ? 'accepted' : 'needsAction'));
      Object.assign(G.mine('s_4'), { responseStatus: 'declined', comment: 'On leave' });
    } });
    const of = () => u.G.data.events.filter((e) => e.recurringEventId === 's').map((e) => u.G.mine(e.id).responseStatus[0]).join('');
    await u.event('Weekly sync');
    let hold = true;
    u.G.set((q) => (q.path.endsWith('/instances') && hold ? { delay: 250 } : 'ok'));
    check('following: no answer can be given before it is said which dates', await u.right('This and following', '.b-pop button', () => [document.querySelector('.b-pop .wr-scope p')?.innerText, [...document.querySelectorAll('.wr-btns button')].every((b) => b.disabled)]), ['Looking at its dates…', true]);
    hold = false;
    const d = (days) => new Date(at(days + 1, 13));
    const md = (x) => x.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    check('following: says how many dates, until when, and which stay', await u.says(), `Answers 6 dates, until ${md(d(42))}, ${d(42).getFullYear()}. 1 date you answered by itself stays: ${md(d(21))} (No). Dates before this one stay as they are.`);
    check('… having sent nothing', u.G.writes.length, 0);
    await u.shot('30-following');
    check('… the popover is inside the window', await u.page.evaluate(() => { const r = document.querySelector('.b-pop').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), true);
    u.G.set((q) => (q.method === 'PATCH' ? { delay: 120 } : 'ok'));
    check('following: shown at once, before Google has it', await u.right('Yes', '.wr-btns button', () => [document.querySelector('.wr-btns [aria-pressed=true]')?.textContent, !document.querySelector('.wr-toast')]), ['Yes', true]);
    await u.click('Yes', '.wr-btns button');
    await u.until(() => /Replied/.test(document.querySelector('.wr-toast')?.innerText));
    check('following: then said, pressed twice or not, one mail', [await u.text('.wr-toast'), of(), u.G.writes.map((w) => w.sendUpdates).sort().join()], ['Replied Yes · Weekly sync · this date and 5 after it', 'aaaadaaa', 'all,none,none,none,none,none']);
    // Changed again, and it stops half-way.
    await sleep(200);
    u.G.writes.length = 0;
    let n = 0;
    // The calendar is read again only later: what is shown until then is what Google said to the reply.
    u.G.set((q) => (q.method === 'PATCH' && ++n > 2 ? { status: 403, reason: 'forbidden' } : q.path.endsWith('/events') ? { delay: 1500 } : 'ok'));
    await u.click('No', '.wr-btns button');
    await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
    check('half-way: says how many have it and which not', /^2 of 6 dates have your reply\. Not yet: .+ and 1 more\. Google refused it.*Try again$/.test(await u.text('.b-pop .wr-err')), true);
    await sleep(100);
    check('… and this date shows what Google has by now', await u.pressed(), 'No');
    await u.shot('31-half-way');
    u.G.set('ok');
    await u.click('next', 'button') || await u.page.keyboard.press('Escape');
    await u.page.waitForSelector('.wr-ir .wr-err', { timeout: 9000 }).catch(() => {});
    await u.shot('32-half-way-list');
    await u.click('Try again', '.wr-ir button');
    await u.until(() => /Replied No/.test(document.querySelector('.wr-toast')?.innerText));
    check('… tried again from the left column: the rest too, one mail in all, the one kept still kept', [of(), u.G.mine('s_4').comment, u.G.writes.filter((w) => w.sendUpdates === 'all').length, await u.page.$('.wr-err')], ['adddddddd'.slice(0, 8), 'On leave', 1, null]);
    check('following: no errors', u.errors, []);

    // From the left column, a series nobody said anything to yet.
    const v = await open({ seed: (G) => { G.weekly('s', 'Weekly sync', at(1, 13), 5); G.weekly('d', 'Daily', at(0, 15), 100, () => 'needsAction', 1); for (const e of G.data.events) if (e.recurringEventId) e.htmlLink = link; } });
    const row = async (title) => v.page.evaluate((t) => { for (const x of document.querySelectorAll('.wr-ir')) x.classList.toggle('t-at', x.innerText.includes(t)); }, title);
    await v.page.waitForSelector('.wr-ir');
    await row('Weekly sync');
    await v.click('This and following', '.t-at button');
    check('list: says which dates too', await v.says('.t-at'), `Answers 5 dates, until ${md(d(28))}, ${d(28).getFullYear()}.`);
    await row('Daily');
    await v.click('This and following', '.t-at button');
    check('list: too many dates: says so, with the way to Google, and no button works', [await v.says('.t-at'), await v.page.$$eval('.t-at .wr-irb button', (l) => l.every((b) => b.disabled))], ['That is 99 dates in the next 12 months, too many for yCal to answer one by one. Answer the whole series in Google Calendar', true]);
    await v.shot('33-following-list');
    await v.click('This event', '.t-at button');
    check('… this date alone still can be', await v.page.$$eval('.t-at .wr-irb button', (l) => l.some((b) => b.disabled)), false);
    await v.page.evaluate(() => document.querySelector('[aria-label="Maybe: Weekly sync"]').click());
    await v.until(() => /Replied/.test(document.querySelector('.wr-toast')?.innerText));
    check('list: all of them with one write, and the series is off the list', [await v.text('.wr-toast'), v.G.writes.map((w) => [w.eventId, w.sendUpdates]), await v.all('.wr-irt span')], ['Replied Maybe · Weekly sync · this date and 4 after it', [['s', 'all']], ['Daily']]);
    check('list: no errors', v.errors, []);

    // Offline.
    const w = await open({ seed: (G) => G.weekly('s', 'Weekly sync', at(1, 13), 5) });
    await w.event('Weekly sync');
    await w.click('This and following', '.b-pop button');
    await w.says();
    w.G.set(() => 'reset');
    await w.click('No', '.wr-btns button');
    await w.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
    check('offline: not sent, said so, no date shown as answered', [/^Not sent\. .*You haven’t replied yet\..*Try again$/.test(await w.text('.b-pop .wr-err')), await w.pressed(), w.G.writes.length], [true, null, 0]);
    await w.until(() => /Look again/.test(document.querySelector('.b-pop .wr-scope')?.innerText));
    check('… nor can it be said which dates', [/Look again$/.test(await w.says()), await w.page.$$eval('.wr-btns button', (l) => l.every((b) => b.disabled))], [true, true]);
    await w.shot('34-following-offline');
    w.G.set('ok');
    await w.click('Try again', '.b-pop .wr-err button');
    await w.until(() => /Replied No/.test(document.querySelector('.wr-toast')?.innerText));
    check('… back again: tried again with all its dates', [w.G.writes.map((x) => x.eventId), w.G.data.events.filter((e) => e.recurringEventId === 's').every((e) => w.G.mine(e.id).responseStatus === 'declined')], [['s'], true]);
    await w.click('Look again', '.b-pop button');
    check('offline: no errors', w.errors, []);

    // Not for one's own series, nor for one event.
    const o = await open({ seed: (G) => {
      for (const e of G.weekly('s', 'My own weekly', at(1, 13), 3, () => 'accepted')) Object.assign(e, { htmlLink: link, attendees: [{ email: WORK, self: true, organizer: true, responseStatus: 'accepted' }, { email: 'ann@example.com', responseStatus: 'accepted' }] });
      G.invite('a', 'Board review', at(1, 16));
    } });
    await o.event('My own weekly');
    check('one’s own series: as before, this date only', [await o.page.$('.b-pop .wr-scope'), await o.all('.b-pop .wr-series')], [null, ['Your own answer only: the meeting stays on, and no guest is emailed.', 'yCal answers this date only. Answer the whole series in Google Calendar']]);
    await o.page.keyboard.press('Escape');
    await o.event('Board review');
    check('one event: as before, no choice', [await o.page.$('.b-pop .wr-scope'), await o.page.$('.b-pop .wr-series'), (await o.all('.wr-btns button'))], [null, null, ['Yes', 'Maybe', 'No']]);
  },

  async followingAgain() {
    const start = async (stop = 0, dates = 9) => {
      const u = await open({ seed: (G) => G.weekly('s', 'Weekly sync', at(-6, 13), dates) });
      u.of = () => u.G.data.events.filter((e) => e.recurringEventId === 's').map((e) => u.G.mine(e.id).responseStatus[0]).join('');
      u.mails = () => u.G.writes.filter((w) => w.sendUpdates === 'all').length;
      u.said = (what) => u.until((t) => document.querySelector('.wr-toast')?.innerText.startsWith(t), what);
      await u.event('Weekly sync');
      await u.click('This and following', '.b-pop button');
      await u.says();
      let n = 0;
      if (stop) u.G.set((q) => (q.method === 'PATCH' && ++n > stop ? { status: 403, reason: 'forbidden' } : 'ok'));
      return u;
    };
    const scenes = [async () => {
      const u = await start(3);
      await u.click('Yes', '.wr-btns button');
      await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      u.G.set('ok');
      await u.click('Yes', '.wr-btns button');
      await u.said('Replied Yes');
      check('half-way, then Yes again instead of Try again: the rest, and no second mail', [u.of(), u.mails(), await u.page.$('.wr-err')], ['naaaaaaaa', 1, null]);
    }, async () => {
      const u = await start();
      u.G.set((q) => (q.method === 'GET' ? { delay: 300 } : 'ok'));
      await u.click('Yes', '.wr-btns button');
      await u.said('Replied Yes');
      await u.click('No', '.wr-btns button');
      await u.said('Replied No');
      check('a slip, corrected the moment it was through: all of them again', [await u.text('.wr-toast'), u.of()], ['Replied No · Weekly sync · this date and 7 after it', 'ndddddddd']);
    }, async () => {
      const u = await start();
      u.G.set((q) => (q.method === 'PATCH' ? { delay: 80 } : 'ok'));
      await u.click('Yes', '.wr-btns button');
      await sleep(40);
      await u.click('No', '.wr-btns button');
      check('another answer while the first is on its way: shown at once', await u.pressed(), 'No');
      await u.said('Replied No');
      check('… and all of them have it', [u.of(), await u.page.$('.wr-err')], ['ndddddddd', null]);
    }, async () => {
      const u = await start();
      u.G.set((q) => (q.method === 'PATCH' ? (/s_[4-8]$/.test(q.path) ? { status: 403, reason: 'forbidden' } : { delay: 200 }) : 'ok'));
      await u.click('Yes', '.wr-btns button');
      await sleep(50);
      await u.click('This event', '.b-pop button');
      await u.click('No', '.wr-btns button');
      await u.said('Replied No');
      check('this date answered by itself meanwhile, and the others stop half-way: that is still said', [await u.text('.wr-toast'), /dates have your reply\. Not yet/.test(await u.text('.b-pop .wr-err')), u.of().slice(0, 2), await u.pressed()], ['Replied No · Weekly sync · this date', true, 'nd', 'No']);
      u.G.set('ok');
      await u.click('Try again', '.b-pop .wr-err button');
      await u.said('Replied Yes');
      check('… the others tried again: this date keeps its own', [u.of(), await u.page.$('.wr-err')], ['ndaaaaaaa', null]);
    }, async () => {
      const u = await start(3);
      await u.click('No', '.wr-btns button');
      await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      u.G.set('ok');
      await u.click('Add a note', '.b-pop button');
      await u.page.type('.wr-note input', 'On leave');
      await u.click('Send', '.wr-note button');
      await u.said('Note sent');
      await sleep(200);
      check('half-way, then a note: what is missing is still said, and nothing yCal wrote is called the user’s own', [/3 of 8 dates/.test(await u.text('.b-pop .wr-err')), / stay/.test((await u.says()).replace('Dates before this one stay', ''))], [true, false]);
      check('… no errors', u.errors, []);
    }, async () => {
      const u = await start(0, 40);
      u.G.set((q) => (q.method === 'PATCH' ? { delay: 60 } : 'ok'));
      await u.click('Yes', '.wr-btns button');
      await u.page.keyboard.press('Escape');
      await u.page.evaluate(() => document.querySelector('[aria-label^="Next"]').click());
      await u.event('Weekly sync');
      for (let k = 0; k < 200 && u.G.writes.length < 5; k++) await sleep(20);
      await u.click('This and following', '.b-pop button');
      check('from the next date on, while the first is half written: what yCal wrote so far is not the user’s own', [/^Answers 38 dates/.test(await u.says()), / by (itself|themselves) /.test(await u.says()), /a+n+$/.test(u.of().slice(1))], [true, false, true]);
      await u.click('No', '.wr-btns button');
      await u.said('Replied No');
      check('from the next date on, while the first is still being written: all of those', [u.of(), await u.page.$('.wr-err')], [`na${'d'.repeat(38)}`, null]);
    }, async () => {
      const u = await start();
      // On the phone; the calendar on screen hasn't heard.
      u.G.mine('s_1').responseStatus = 'accepted';
      await u.click('This event', '.b-pop button');
      await u.click('This and following', '.b-pop button');
      await u.says();
      await u.click('Yes', '.wr-btns button');
      await u.said('Replied Yes');
      check('the clicked date had the answer already, unseen: the organizer hears of the others', [u.of(), u.mails()], ['naaaaaaaa', 1]);
      const v = await start(3);
      await v.click('Yes', '.wr-btns button');
      await v.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      v.G.set('ok');
      await v.click('This event', '.b-pop button');
      await v.click('No', '.wr-btns button');
      await v.said('Replied No');
      await v.click('This and following', '.b-pop button');
      await v.says();
      await v.click('Yes', '.wr-btns button');
      await v.said('Replied Yes');
      const last = v.G.writes.filter((w) => w.sendUpdates === 'all').pop();
      check('Yes from here on, this one No, and Yes again: the last the organizer hears is Yes', [v.of(), last.body.attendees[0].responseStatus, v.mails()], ['naaaaaaaa', 'accepted', 3]);
    }, async () => {
      const u = await start(3);
      await u.click('Yes', '.wr-btns button');
      await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      u.G.set(() => 'reset');
      await u.click('Try again', '.b-pop .wr-err button');
      await u.until(() => /offline|reached/.test(document.querySelector('.b-pop .wr-err')?.innerText));
      check('half-way, then tried again offline: it is not said that nothing was sent', /^Some of its dates have your reply, others don’t yet\. /.test(await u.text('.b-pop .wr-err')), true);
      u.G.set('ok');
      await u.click('This event', '.b-pop button');
      await u.click('No', '.wr-btns button');
      await u.said('Replied No');
      check('… and it stays when this date gets an answer of its own', /^Some of its dates/.test(await u.text('.b-pop .wr-err')), true);
    }, async () => {
      // A series without end, and one of its dates answered elsewhere since.
      const u = await open({ seed: (G) => G.weekly('s', 'Weekly sync', at(1, 13), 80) });
      await u.event('Weekly sync');
      await u.click('This and following', '.b-pop button');
      check('no end in sight: says every date, and how many in 12 months', await u.says(), 'Answers every date from here on, 53 in the next 12 months.');
      u.G.mine('s_2').responseStatus = 'declined';
      await u.click('Yes', '.wr-btns button');
      await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      check('… not so any more: nothing is sent, and it is not offered to try the same again', [/^Not sent\. One of its dates.*Dismiss$/.test(await u.text('.b-pop .wr-err')), u.G.writes.length], [true, 0]);
      await u.until(() => /until/.test(document.querySelector('.b-pop .wr-scope')?.innerText));
      check('… what is said now is what can be done', /^Answers 52 dates, until .+ Later ones are left as they are\. 1 date you answered by itself stays: .+ \(No\)\.$/.test(await u.says()), true);
      await u.shot('35-following-left');
    }];
    await Promise.all(scenes.map((f) => f()));
  },

  /** Answered from one date on, then from another one of the same series. */
  async otherStart() {
    /** One date a day, six of them side by side. */
    const start = async (n, was) => {
      const u = await open({ seed: (G) => G.weekly('s', 'Daily sync', at(8 - new Date(at(0, 0)).getDay(), 13), n, was, 1) });
      const of = () => u.G.data.events.filter((e) => e.recurringEventId === 's').map((e) => u.G.mine(e.id).responseStatus[0]).join('');
      const said = (what) => u.until((t) => document.querySelector('.wr-toast')?.innerText.startsWith(t), what);
      const shown = () => u.page.$$eval('.tv-event[title="Daily sync"]', (l) => l.length);
      for (let k = 0; k < 3 && await shown() < 6; k++) { await u.page.evaluate(() => document.querySelector('[aria-label^="Next"]').click()); await sleep(400); }
      const pick = async (k, scope) => {
        await u.page.keyboard.press('Escape');
        await u.page.evaluate((n) => [...document.querySelectorAll('.tv-event[title="Daily sync"]')].sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)[n].click(), k);
        await u.page.waitForSelector('.b-pop .wr-btns');
        await u.click(scope, '.b-pop button');
        return scope === 'This event' ? null : u.says();
      };
      const answer = async (word) => { const n = u.G.writes.length; await u.click(word, '.wr-btns button'); for (let k = 0; k < 200 && u.G.writes.length === n; k++) await sleep(20); await said(`Replied ${word}`); await sleep(100); };
      return { u, of, pick, answer, said };
    };
    await Promise.all([async () => {
      const { u, of, pick, answer } = await start(10, (k) => (k === 9 ? 'declined' : 'needsAction'));
      await pick(0, 'This and following'); await answer('Yes');
      await pick(1, 'This and following'); await answer('No');
      await pick(3, 'This event'); await answer('Yes');
      check('from another date on: the one answered by itself since is said to stay, and the one from before', / 2 dates you answered by themselves stay: .+ \(Yes\), .+ \(No\)\./.test(await pick(2, 'This and following')), true);
      await answer('Maybe');
      check('… and they stay', of(), 'adtatttttd');
      await pick(3, 'This and following'); await answer('No');
      check('… until a newer answer takes them along', [/ 1 date you answered by itself stays: .+ \(No\)\./.test(await pick(2, 'This and following')), of()], [true, 'adtddddddd']);
      check('from another date on: no errors', u.errors, []);
    }, async () => {
      // The last two answered alike, each by itself.
      const { u, of, pick, answer } = await start(6, () => 'needsAction');
      await pick(4, 'This event'); await answer('No');
      await pick(5, 'This event'); await answer('No');
      check('two answered alike with This event: from the first of them on, the other is said to stay', /^Answers this date: no other goes with it\. 1 date you answered by itself stays: .+ \(No\)\. Dates before this one stay as they are\.$/.test(await pick(4, 'This and following')), true);
      await answer('Yes');
      check('… and it does', of(), 'nnnnad');
      // Said to be taken along, but nothing was sent: still its own.
      await pick(5, 'This and following');
      u.G.set(() => 'reset');
      await u.click('Maybe', '.wr-btns button');
      await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      u.G.set('ok');
      check('… also after an answer from it on that was never sent', / 1 date you answered by itself stays: .+ \(No\)\./.test(await pick(4, 'This and following')), true);
    }, async () => {
      const { of, pick, answer } = await start(6, (k) => (k > 3 ? 'declined' : 'needsAction'));
      check('answered alike before this window: it is said that the other changes too', /^Answers 2 dates, until .+ \(now 2 No\)\. Others with the same answer as this date change too\. Dates before this one stay as they are\.$/.test(await pick(4, 'This and following')), true);
      await answer('Yes');
      check('… and it does', of(), 'nnnnaa');
    }, async () => {
      const { pick, answer } = await start(6, (k) => (k > 2 ? 'declined' : 'needsAction'));
      await pick(5, 'This event'); await answer('Yes'); await answer('No');
      check('one alike changes, another alike stays: said so that both are true', /\(now 2 No\)\. Others with the same answer as this date change too, except the ones named next\. 1 date you answered by itself stays: .+ \(No\)\./.test(await pick(3, 'This and following')), true);
    }, async () => {
      // Google fails, having written nothing: yCal can't tell.
      const { u, of, pick, answer } = await start(6, () => 'needsAction');
      await pick(5, 'This event'); await answer('No');
      await pick(5, 'This and following');
      u.G.set((q) => (q.method === 'PATCH' ? 503 : 'ok'));
      await u.click('Maybe', '.wr-btns button');
      await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      u.G.set('ok');
      check('nobody can tell whether it was taken along: it stays', / 1 date you answered by itself stays: .+ \(No\)\./.test(await pick(4, 'This and following')), true);
      await answer('Yes');
      check('… and keeps its answer', of(), 'nnnnad');
    }, async () => {
      const { u, of, pick, answer, said } = await start(6, () => 'needsAction');
      await pick(0, 'This and following'); await answer('Yes');
      const refused = async () => {
        await pick(3, 'This event');
        u.G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok'));
        await u.click('No', '.wr-btns button');
        await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
        u.G.set('ok');
      };
      await refused();
      check('This event, not sent: that date has no answer of its own', /^Answers 4 dates, until /.test(await pick(2, 'This and following')), true);
      await answer('Maybe');
      check('… and goes along', of(), 'aatttt');
      await refused();
      await u.click('Try again', '.b-pop .wr-err button');
      await said('Replied No');
      check('… tried again and sent: now it has', / 1 date you answered by itself stays: .+ \(No\)\./.test(await pick(2, 'This and following')), true);
    }, ...['pressed again', 'Try again'].map((how) => async () => {
      // Yes stops half-way, No from the date before it goes through: the last they heard is No.
      const { u, of, pick, answer, said } = await start(6, () => 'accepted');
      for (const k of [0, 1, 2, 3, 4, 5]) u.G.mine(`s_${k}`).responseStatus = 'needsAction';
      let n = 0;
      await pick(1, 'This and following');
      u.G.set((q) => (q.method === 'PATCH' && ++n > 2 ? { status: 403, reason: 'forbidden' } : 'ok'));
      await u.click('Yes', '.wr-btns button');
      await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
      u.G.set('ok');
      await pick(0, 'This and following'); await answer('No');
      const none = of();
      if (how === 'Try again') { await pick(1, 'This event'); await u.click('Try again', '.b-pop .wr-err button'); await said('Replied Yes'); } else { await pick(1, 'This and following'); await answer('Yes'); }
      const mails = u.G.writes.filter((w) => w.sendUpdates === 'all').map((w) => w.body.attendees[0].responseStatus);
      check(`Yes half-way, No from the date before, Yes ${how}: the organizer hears each, last of all the Yes`, [none, of().slice(0, 2), mails], ['dddddd', 'da', ['accepted', 'declined', 'accepted']]);
    })].map((f) => f()));
  },

  /** yCal was killed after the first of the dates; the same answer is pressed again, not Try again. */
  async killed() {
    const u = await open({
      seed: (G) => G.weekly('s', 'Weekly sync', at(-6, 13), 6),
      before: async (main, G) => {
        const plan = await main.planFollowing({ accountId: 'work-acct', eventId: 's_1' });
        const e = G.data.events.find((x) => x.id === 's_1');
        fs.writeFileSync(path.join(globalThis.__offline.userData, 'reply-outbox.json'), JSON.stringify([{
          accountId: 'work-acct', eventId: 's_1', answer: 'accepted', note: '',
          following: { dates: Object.fromEntries(plan.dates.map((d) => [d.id, [d.rsvp]])), keep: [], whole: plan.whole, lead: 's_1' },
          event: { id: 's_1', accountId: 'work-acct', calendarId: WORK, title: 'Weekly sync', recurringEventId: 's', start: e.start.dateTime, end: e.end.dateTime, rsvp: 'needsAction' },
        }]));
        G.mine('s_1').responseStatus = 'accepted';
      },
    });
    await u.event('Weekly sync');
    await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
    check('killed half-way: said in the next window', /Trying again answers only the rest/.test(await u.text('.b-pop .wr-err')), true);
    await u.click('This and following', '.b-pop button');
    await u.says();
    await u.click('Yes', '.wr-btns button');
    await u.until(() => /Replied Yes/.test(document.querySelector('.wr-toast')?.innerText));
    check('… the same answer pressed again: the rest gets it, and no second mail', [u.G.data.events.filter((e) => e.recurringEventId === 's').map((e) => u.G.mine(e.id).responseStatus[0]).join(''), u.G.writes.map((w) => w.sendUpdates)], ['naaaaa', ['none', 'none', 'none', 'none']]);
  },

  async list() {
    const u = await open({ seed: (G) => { G.invite('b', 'Late review', at(2, 10)); G.weekly('s', 'Weekly sync', at(1, 13), 5); G.invite('c', 'Colleague’s own', at(1, 9), 'needsAction', { calendarId: 'colleague@example.com', attendees: [{ email: 'colleague@example.com', self: true, responseStatus: 'needsAction' }] }); } });
    await u.page.waitForSelector('.wr-ir');
    check('list: soonest first, a series once, nobody else’s', (await u.all('.wr-irt span')), ['Weekly sync', 'Late review']);
    await u.shot('4-list');
    await u.page.evaluate(() => document.querySelector('[aria-label="Yes: Weekly sync"]').click());
    await sleep(100);
    await u.page.evaluate(() => document.querySelector('[aria-label="No: Late review"]').click());
    await sleep(60);
    check('list: an answered one leaves it at once', await u.page.$('[aria-label="No: Late review"]'), null);
    await u.until(() => /Replied No/.test(document.querySelector('.wr-toast')?.innerText));
    check('list: both answered, of the series that date only', [u.G.data.events.filter((e) => e.recurringEventId === 's').map((e) => u.G.mine(e.id).responseStatus), u.G.mine('b').responseStatus], [['accepted', ...Array(4).fill('needsAction')], 'declined']);
    const next = new Date(at(8, 13));
    check('… and its next date is asked about, again for that date only', [await u.all('.wr-irt span'), (await u.text('.wr-irt small')).includes(` ${next.getDate()} · `), await u.chosen('.wr-ir')], [['Weekly sync'], true, 'This event']);
    check('list: no errors', u.errors, []);
  },

  async closedPopover() {
    const u = await open({ seed: (G) => G.invite('a', 'Board review', at(0, 13), 'tentative') });
    await u.event('Board review');
    u.G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok'));
    await u.click('No', '.wr-btns button');
    await u.page.keyboard.press('Escape');
    await u.page.waitForSelector('.wr-ir .wr-err', { timeout: 9000 }).catch(() => {});
    check('refused after its popover was closed: said in the left column', [await u.page.$('.b-pop'), /^Not sent\..*Your reply is still Maybe\./.test(await u.text('.wr-ir .wr-err'))], [null, true]);
    await u.shot('10-popover-closed');
    await u.click('Dismiss', '.wr-ir button');
    await u.until(() => !document.querySelector('.wr-inv'));
    check('… and can be put away, sending nothing', [await u.page.$('.wr-inv'), u.G.mine('a').responseStatus], [null, 'tentative']);
  },

  async switchedOn() {
    const u = await open({ write: { enabled: false }, scopes: () => ['openid'], seed: (G) => G.invite('a', 'Board review', at(0, 13)) });
    await u.page.click('[aria-label="Settings"]');
    await u.click('Accounts', '.prefs-tab');
    await u.page.click('.pref-write [role="switch"], .pref-write button, .pref-write input');
    await u.page.waitForSelector('.pref-write .wr-perm', { timeout: 5000 }).catch(() => {});
    check('just switched on: Settings says at once who has to sign in', await u.text('.pref-write .wr-perm span'), 'Not allowed yet on this Mac: work@example.com, home@example.com');
    await u.page.keyboard.press('Escape');
    await u.event('Board review');
    check('… and no reply buttons that could not work', [await u.page.$('.wr-btns'), await u.page.$('.wr-irb'), !!(await u.page.$('.b-pop .wr-perm'))], [null, null, true]);
  },

  async organizer() {
    const seed = (G) => G.invite('mine', 'My own review', at(0, 13), 'accepted', { attendees: [{ email: WORK, self: true, organizer: true, responseStatus: 'accepted' }, { email: 'ann@example.com', displayName: 'Ann Lee', responseStatus: 'accepted' }] });
    const own = await open({ seed });
    await own.event('My own review');
    check('the user’s own meeting: buttons, and what they do', [await own.pressed(), await own.text('.wr-org'), await own.page.$('.b-rsvp'), await own.text('.b-pop .wr-series')],
      ['Yes', 'You’re the organizer', null, 'Your own answer only: the meeting stays on, and no guest is emailed.']);
    await own.shot('13-organizer');
    await own.click('No', '.wr-btns button');
    check('… No goes out without mail', [await own.toast(), own.G.mine('mine').responseStatus, own.G.writes.map((w) => w.sendUpdates), await own.pressed()], ['Replied No · My own review', 'declined', ['none'], 'No']);
    check('… and offers no note, there is nobody to read it', (await own.all('.b-pop button')).includes('Add a note'), false);
    const u = await open({ scopes: () => ['openid'], seed });
    await u.event('My own review');
    check('not allowed on this Mac: the note and the answer', [await u.page.$('.wr-btns'), await u.text('.wr-org'), await u.text('.b-rsvp')], [null, 'You’re the organizer', 'Accepted']);
    check('… on one line with the answer, inside the popover', await u.page.evaluate(() => {
      const [o, r, p] = ['.wr-org', '.b-rsvp', '.b-pop'].map((s) => document.querySelector(s).getBoundingClientRect());
      return [Math.abs((o.top + o.bottom) - (r.top + r.bottom)) < 3, o.right <= r.left, r.right <= p.right];
    }), [true, true, true]);
    // A past meeting has up to three icons on the same line.
    check('… also with minutes, a transcript and the Google link beside it', await u.page.evaluate(() => {
      const bar = document.querySelector('.b-pop .b-pa');
      bar.querySelectorAll('.b-ico').forEach((b) => b.remove());
      for (let i = 0; i < 3; i++) { const b = document.createElement('button'); b.className = 'b-ico'; b.innerHTML = '<svg width="15" height="15"></svg>'; bar.prepend(b); }
      return [bar.scrollWidth <= bar.clientWidth, document.querySelector('.b-rsvp').getBoundingClientRect().right <= bar.getBoundingClientRect().right + 0.5];
    }), [true, true]);
    await u.shot('14-organizer-icons');
    const off = await open({ write: { enabled: false }, seed });
    await off.event('My own review');
    check('… and nothing of it with the setting off', [await off.page.$('.wr-org'), await off.text('.b-rsvp')], [null, 'Accepted']);
  },

  async edit() {
    const u = await open({ seed: (G) => { const e = G.own('m', 'Plan review', at(2, 13)); e.start.dateTime = new Date(at(2, 13) + 10 * 60_000).toISOString(); e.end.dateTime = new Date(at(2, 14) + 5 * 60_000).toISOString(); } });
    const pencil = () => u.page.click('.b-pop [aria-label="Edit"]').then(() => u.page.waitForSelector('.wr-new .wr-title'));
    const go = () => u.page.$eval('.wr-new .wr-nf .wr-go', (b) => [b.textContent, b.disabled]);
    await u.click('day', '.b-seg button'); await u.click('week', '.b-seg button');
    if (!(await u.page.$('.tv-event[title="Plan review"]'))) await u.page.click('.b-nav .b-ico:last-child');
    await u.event('Plan review');
    await pencil();
    const values = () => u.page.$$eval('.wr-new .wr-title, .wr-new select', (l) => l.map((x) => (x.tagName === 'SELECT' ? x.selectedOptions[0].textContent : x.value)));
    const v = await values();
    check('edit: the form has the event as it is, also at odd minutes', [v[0], v[2], v[3], await u.all('.wr-g'), await go(), await u.page.$('.wr-hear')], ['Plan review', '1:10p', '2:05p (55 min)', ['You', 'Ann Lee', 'bob@example.com'], ['Save', true], null]);
    await u.page.focus('.wr-title'); await u.page.keyboard.press('End'); await u.page.keyboard.type(', final');
    check('… a new title: who will hear of it, before anything is sent', [await u.text('.wr-hear'), await go()], ['Ann Lee and bob@example.com get an email about the change.', ['Save and email 2', false]]);
    await u.shot('20-edit');
    await u.page.keyboard.press('Enter');
    await u.page.waitForSelector('.wr-nf.wait');
    await u.page.click('[aria-label="New event"]');
    check('… while it waits, another form can’t push it aside', [await u.text('.wr-toast'), await u.page.$eval('.wr-title', (x) => x.value)], ['One event is still being sent. Undo it or wait a moment.', 'Plan review, final']);
    await u.click('Undo', '.wr-nf button');
    await sleep(5500);
    check('… Undo: nothing is sent, and the form is still there', [u.G.writes.length, await go()], [0, ['Save and email 2', false]]);
    await u.click('Save and email 2');
    await u.until(() => !document.querySelector('.wr-new'));
    check('… saved: the title only, so the times and answers are not touched', [u.G.writes.map((w) => [w.sendUpdates, w.body]), await u.until(() => document.querySelector('.tv-event[title="Plan review, final"]'))], [[['all', { summary: 'Plan review, final' }]], true]);

    await u.event('Plan review, final');
    await pencil();
    await u.page.select('[aria-label="Starts"]', String(15 * 60));
    check('a new start keeps the length and says what happens to the replies', [(await values()).slice(2), await u.text('.wr-hear')], [['3p', '3:55p (55 min)'], 'Ann Lee and bob@example.com get an email about the change. A new start clears the replies given so far: Google asks for them again.']);
    await u.page.click('[aria-label="Remove bob@example.com"]');
    await u.page.focus('.wr-gin input'); await u.page.keyboard.type('carl@example.com'); await u.page.keyboard.press('Enter');
    check('… one off, one on: each is told their own thing', [await u.text('.wr-hear'), await go()], ['Ann Lee gets an email about the change. A new start clears the replies given so far: Google asks for them again. carl@example.com gets an invitation. bob@example.com gets a cancellation.', ['Save and email 3', false]]);
    await u.shot('21-edit-all');
    u.G.set((q) => (q.method === 'PATCH' ? { status: 412, reason: 'conditionNotMet' } : 'ok'));
    await u.click('Save and email 3');
    await u.page.waitForSelector('.wr-new .wr-err', { timeout: 9000 }).catch(() => {});
    check('… changed elsewhere meanwhile: says so, the form stays', [await u.text('.wr-new .wr-err'), await go()], ['Not saved. Somebody answered or changed this event just now. Close this and open the event again to see it, or press Save to try once more.', ['Save and email 3', false]]);
    await u.shot('22-edit-changed');
    u.G.set(() => 'ok');
    await u.click('Save and email 3');
    await u.until(() => !document.querySelector('.wr-new'));
    const m = u.G.data.events.find((e) => e.id === 'm');
    check('… and saves on the next try', [new Date(m.start.dateTime).getHours(), m.attendees.map((a) => a.email.split('@')[0])], [15, ['work', 'ann', 'carl']]);
    check('no errors in the window', u.errors, []);
  },

  async editNot() {
    const u = await open({ seed: (G) => {
      G.invite('a', 'Board review', at(0, 13)); G.own('r', 'Room review', at(0, 15)).attendees.push({ email: 'r1@resource.calendar.google.com', displayName: 'Room 1', resource: true, responseStatus: 'accepted' });
      const [x] = G.weekly('s', 'Weekly sync', at(0, 17), 3); Object.assign(x, { organizer: { email: WORK, self: true }, htmlLink: 'https://calendar.google.com/x', attendees: [{ email: WORK, self: true, organizer: true, responseStatus: 'accepted' }] });
      for (const e of G.data.events) if (['a', 'r', 's_0'].includes(e.id)) { const ms = Date.now() + 2 * HOUR; if (Date.parse(e.end.dateTime) < ms) e.end.dateTime = new Date(Math.min(ms, at(1, 0) - 60_000)).toISOString(); }
    } });
    await u.event('Board review');
    const tip = () => u.page.$eval('.b-pop [aria-label^="Edit"]', (b) => [b.getAttribute('aria-disabled'), b.dataset.tip]);
    check('somebody else’s event: the pencil says why not', await tip(), ['true', 'Only the organizer can change this event.']);
    await u.page.hover('.b-pop [aria-label^="Edit"]'); await u.shot('23-edit-not');
    await u.page.click('.b-pop [aria-label^="Edit"]'); await sleep(200);
    check('… and does nothing', [await u.page.$('.wr-new'), !!(await u.page.$('.b-pop'))], [null, true]);
    await u.page.keyboard.press('Escape');
    await u.event('Room review'); await u.page.click('.b-pop [aria-label="Edit"]'); await u.page.waitForSelector('.wr-new');
    check('a room is booked: the time stays, and why', [await u.page.$$eval('.wr-new select', (l) => l.map((x) => x.disabled)), await u.text('.wr-kept'), await u.all('.wr-g')], [[true, true, true], 'A room is booked, so the time can only be changed in Google Calendar.', ['You', 'Ann Lee', 'bob@example.com']]);
    await u.shot('24-edit-room');
    await u.page.keyboard.press('Escape');
    await u.event('Weekly sync'); await u.page.click('.b-pop [aria-label="Edit"]'); await u.page.waitForSelector('.wr-new');
    check('one date of a series: says so, with the way to the whole', await u.text('.wr-new .wr-series'), 'Changes this date only. Change the whole series in Google Calendar');
    await u.shot('25-edit-series');
    const off = await open({ write: null, seed: (G) => G.own('m', 'Plan review', at(0, 13)) });
    await off.event('Plan review');
    check('switched off: no pencil', await off.page.$('.b-pop [aria-label^="Edit"]'), null);
    const no = await open({ scopes: () => ['openid'], seed: (G) => G.own('m', 'Plan review', at(0, 13)) });
    await no.event('Plan review');
    check('not allowed on this Mac: no pencil', await no.page.$('.b-pop [aria-label^="Edit"]'), null);
  },

  async openFromList() {
    const u = await open({ seed: (G) => G.invite('b', 'Next week review', at(8, 11)) });
    await u.page.waitForSelector('.wr-ir');
    await u.click('month', '.b-seg button');
    await u.page.click('.wr-irt');
    check('list: a click opens it, in its week', [await u.page.waitForSelector('.b-pop .wr-btns', { timeout: 4000 }).then(() => true, () => false), await u.text('.b-pop .pp-title'), await u.page.$$eval('.tv-event.sel[title="Next week review"]', (x) => x.length)], [true, 'Next week review', 1]);
  },

  async refused() {
    const u = await open({ seed: (G) => { G.invite('a', 'Board review', at(0, 13)); } });
    await u.event('Board review');
    u.G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbiddenForNonOrganizer' } : 'ok'));
    await u.click('Yes', '.wr-btns button');
    await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
    check('refused: said in words, not shown as replied', [/^Not sent\. Google refused it.*You haven’t replied yet\./.test(await u.text('.b-pop .wr-err')), await u.pressed(), await u.page.$('.wr-toast')], [true, null, null]);
    await u.shot('5-refused');
    u.G.set('ok');
    await u.click('Try again', '.b-pop button');
    await u.toast();
    check('refused, tried again: sent at once', [await u.pressed(), await u.page.$('.wr-err'), PATCHES(u.G).length], ['Yes', null, 1]);
  },

  async offline() {
    const u = await open({ seed: (G) => { G.invite('a', 'Board review', at(0, 13), 'tentative'); } });
    await u.event('Board review');
    u.G.set('reset');
    await u.click('No', '.wr-btns button');
    await u.page.waitForSelector('.b-pop .wr-err', { timeout: 9000 }).catch(() => {});
    check('offline: says the old reply still stands', [/^Not sent\. .*Your reply is still Maybe\./.test(await u.text('.b-pop .wr-err')), await u.pressed()], [true, 'Maybe']);
  },

  async permission() {
    const u = await open({ scopes: () => ['openid'], seed: (G) => G.invite('a', 'Board review', at(0, 13)) });
    await u.event('Board review');
    await u.page.waitForSelector('.wr-perm');
    check('not allowed on this Mac: says what to do, offers no buttons', [await u.text('.wr-perm'), await u.page.$('.wr-btns'), await u.page.$('.wr-irb')], ['To reply from yCal, sign in to work@example.com again. Sign in again', null, null]);
    check('… and still shows the answer there is', await u.text('.b-rsvp'), 'Needs response');
    await u.page.keyboard.press('Escape');
    await u.page.click('[aria-label="New event"]');
    check('… nor an event form that could not work', [/sign in to Google again/.test(await u.text('.wr-new')), await u.page.$eval('.wr-go', (b) => b.disabled)], [true, true]);
    await u.page.keyboard.press('Escape');
    await u.page.click('[aria-label="Settings"]');
    await u.click('Accounts', '.prefs-tab');
    check('… and Settings names the accounts', /Not allowed yet on this Mac: work@example\.com, home@example\.com/.test(await u.text('.pref-write')), true);
    await u.shot('6-settings');
  },

  async create() {
    const u = await open({ seed: (G) => { for (const d of [1, 2, 3]) G.invite(`p${d}`, `Past ${d}`, at(-d, 5), 'accepted', { attendees: [{ email: WORK, self: true, responseStatus: 'accepted' }, { email: 'ann@example.com', displayName: 'Ann Lee', responseStatus: 'accepted' }] }); } });
    const spot = await u.page.evaluate(() => {
      const body = document.querySelector('.tv-body').getBoundingClientRect();
      for (const c of document.querySelectorAll('.tv-col')) {
        const r = c.getBoundingClientRect(); const x = r.left + r.width / 2;
        for (let y = Math.ceil(body.top) + 20; y < body.bottom - 90; y += 7) if ([0, 20, 40, 60].every((k) => { const e = document.elementFromPoint(x, y + k); return e === c || e?.matches('.tv-grid-row'); })) return { x, y };
      }
      return null;
    });
    await u.page.mouse.move(spot.x, spot.y); await u.page.mouse.down(); await u.page.mouse.move(spot.x, spot.y + 20, { steps: 3 }); await u.page.mouse.move(spot.x, spot.y + 45, { steps: 3 }); await u.page.mouse.up();
    await u.page.waitForSelector('.wr-title');
    await u.page.keyboard.type('Quarter plan: sdf');
    check('create: typing in the form is only typing', [await u.page.$eval('.wr-title', (e) => e.value), await u.page.$eval('.b-seg .on', (e) => e.textContent), /Quarter plan/.test(await u.text('.wr-draft'))], ['Quarter plan: sdf', 'week', true]);
    const picked = await u.page.$$eval('.wr-row select', (s) => s.map((x) => x.value));
    await u.page.focus('.wr-gin input');
    await u.page.waitForSelector('.wr-sug button');
    check('create: the people met most are offered', (await u.all('.wr-sug button span'))[0].startsWith('Ann Lee'), true);
    await u.page.keyboard.type('le');
    await u.page.keyboard.press('Enter');
    await u.page.keyboard.type('new.person@other.org');
    await u.page.keyboard.press('Enter');
    check('create: both on the list, with the user', await u.all('.wr-g'), ['You', 'Ann Lee', 'new.person@other.org']);
    await u.shot('7-form');
    await u.page.focus('.wr-title'); await u.page.keyboard.press('Enter');
    await sleep(300);
    check('create: Enter in the title sends it, and is not taken for an Undo as well', !!(await u.page.$('.wr-nf.wait')), true);
    await sleep(1200);
    check('create: waits before inviting', [u.G.writes.length, await u.text('.wr-nf')], [0, 'Inviting 2… Undo']);
    await u.click('Undo', '.wr-nf button');
    await sleep(4500);
    check('create, Undo: nothing sent, the form is as it was', [u.G.writes.length, await u.all('.wr-g'), await u.page.$eval('.wr-title', (e) => e.value)], [0, ['You', 'Ann Lee', 'new.person@other.org'], 'Quarter plan: sdf']);
    u.G.set((q) => (q.method === 'POST' ? { status: 403, reason: 'forbidden' } : 'ok'));
    await u.click('Create and invite 2');
    await u.page.waitForSelector('.wr-new .wr-err', { timeout: 9000 }).catch(() => {});
    check('create, refused: said, the form stays, nothing on the grid', [/^Not created\. Google refused it.*No invites were sent\.$/.test(await u.text('.wr-new .wr-err')), await u.page.$$eval('.tv-event[title="Quarter plan: sdf"]', (x) => x.length)], [true, 0]);
    await u.shot('8-create-refused');
    u.G.set('ok');
    await u.click('Create and invite 2');
    check('create: says so', await u.toast(), 'Created · 2 invited');
    const w = u.G.writes.find((x) => x.method === 'POST');
    const s = new Date(w.body.start.dateTime);
    const ymd = `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, '0')}-${String(s.getDate()).padStart(2, '0')}`;
    check('create: at the time that was dragged', [ymd, s.getHours() * 60 + s.getMinutes(), (Date.parse(w.body.end.dateTime) - s.getTime()) / 60_000], [picked[0], Number(picked[1]), Number(picked[2]) - Number(picked[1])]);
    check('create: one event, all three on its list', [u.G.data.events.filter((e) => e.summary === 'Quarter plan: sdf').length, w.body.attendees.map((a) => a.email)], [1, [WORK, 'ann@example.com', 'new.person@other.org']]);
    await sleep(700);
    check('create: on the grid, once, also after the refresh', [await u.page.$$eval('.tv-event[title="Quarter plan: sdf"]', (x) => x.length), await u.page.$('.wr-new'), await u.page.$('.wr-draft')], [1, null, null]);
    check('create: no errors', u.errors, []);
  },

  async createUnsure() {
    // It got through, and nobody could tell.
    const u = await open();
    await u.page.click('[aria-label="New event"]');
    await u.page.waitForSelector('.wr-title');
    await u.page.type('.wr-title', 'Quiet hour');
    const cal = () => u.page.$eval('[aria-label="Calendar"]', (s) => [s.matches(':disabled'), s.value, s.options.length > 1]);
    const [, chosen] = await cal();
    check('unsure: the calendar can be chosen before anything is sent', await cal(), [false, chosen, true]);
    let dead = false;
    u.G.set((q) => { if (q.method === 'POST') { dead = true; return { lost: true }; } return dead ? 'reset' : 'ok'; });
    await u.page.focus('.wr-title');
    await u.page.keyboard.press('Enter');
    await u.page.waitForSelector('.wr-new .wr-err', { timeout: 9000 }).catch(() => {});
    check('created or not, nobody can tell: the calendar stays, the rest can be changed', [/can’t tell whether the event was created/.test(await u.text('.wr-new .wr-err')), await cal(), await u.page.$eval('.wr-title', (e) => e.disabled), await u.text('.wr-kept')], [true, [true, chosen, true], false, 'The event may already be on this calendar.']);
    await u.shot('13-unsure');
    u.G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok'));
    await u.page.focus('.wr-title');
    await u.page.keyboard.type(', longer');
    await u.page.keyboard.press('Enter');
    await u.until(() => /already created/.test(document.querySelector('.wr-new .wr-err')?.innerText));
    check('… it was, and the change is refused: says so, not that nothing was created', [/^The event was already created by an earlier try, but without your latest changes\. Google refused it/.test(await u.text('.wr-new .wr-err')), /Not created|No invites/.test(await u.text('.wr-new .wr-err')), await cal()], [true, false, [true, chosen, true]]);
    u.G.set((q) => (q.method === 'POST' ? { status: 403, reason: 'forbidden' } : 'ok'));
    await u.page.focus('.wr-title');
    await u.page.keyboard.press('Enter');
    await u.until(() => /^Not saved/.test(document.querySelector('.wr-new .wr-err')?.innerText));
    check('… nor when a later try is refused altogether', /^Not saved\. (?!.*(Not created|No invites))/.test(await u.text('.wr-new .wr-err')), true);
    u.G.set('ok');
    await u.page.focus('.wr-title');
    await u.page.keyboard.press('Enter');
    await u.toast();
    check('… and in the end one event, up to date', u.G.data.events.filter((e) => /^Quiet hour/.test(e.summary)).map((e) => [e.calendarId, e.summary]), [[chosen.split('|')[1], 'Quiet hour, longer']]);
    await u.page.click('[aria-label="New event"]');
    await u.page.waitForSelector('.wr-title');
    check('… a new form can choose its calendar again', (await cal())[0], false);
    check('unsure: no errors', u.errors, []);
  },

  async createAlone() {
    const u = await open();
    await u.click('month', '.b-seg button');
    await u.page.click('[aria-label="New event"]');
    await u.page.waitForSelector('.wr-title');
    await u.page.type('.wr-title', 'Focus');
    await u.page.keyboard.press('Enter');
    check('create without guests, from the month view: at once', [await u.toast(), u.G.writes.length, u.G.writes[0]?.sendUpdates], ['Created', 1, 'none']);
    await u.until(() => /Focus/.test(document.querySelector('.main').innerText));
    check('… and it is on the month', /Focus/.test(await u.text('.main')), true);
    await u.page.click('[aria-label="New event"]');
    await u.page.waitForSelector('.wr-title');
    await u.page.keyboard.press('Escape');
    await sleep(100);
    check('Esc closes the form', await u.page.$('.wr-new'), null);
  },
};

try {
  // The first load bundles the dependencies and may reload the page.
  await Promise.all([PORT, PORT + 1].map(async (port) => { const u = await open({ port }).catch(() => null); await sleep(2000); await u?.ctx.close(); }));
  const only = process.argv[2];
  const names = Object.keys(scenarios).filter((n) => !only || n === only);
  // They mostly wait (an Undo takes 5 s): side by side, a few at a time.
  const next = async () => { for (let n = names.shift(); n; n = names.shift()) await scenarios[n]().catch((e) => truthy(`${n}: ran to its end`, false, e.stack)); };
  await Promise.all([next(), next(), next(), next()]);
} finally {
  await browser.close();
  for (const s of servers) await s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
