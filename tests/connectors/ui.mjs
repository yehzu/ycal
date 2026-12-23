// Messages on the intent page, in the REAL renderer (browser harness, headless
// Chrome) on the REAL service around the fake connector. What only the screen
// can get wrong: the page moving by itself, a box losing what is being typed,
// a key meant for the input method sending something, the page changing at all
// with the setting off.
//   npm i --no-save puppeteer-core && npm run test:connectors-ui
//   SHOTS=/abs/dir also writes screenshots.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, checker } from './harness.mjs';

const { check, done } = checker();
const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
const port = Number(process.env.HARNESS_PORT || 5317);
process.env.HARNESS_PORT = String(port);
const server = await createServer({ configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'error' });
await server.listen();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-conn-ui-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, userDataDir: profile,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SHOTS = process.env.SHOTS;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };

async function open(query, { height = 900 } = {}) {
  const p = await browser.newPage(); await p.setViewport({ width: 1440, height }); p.setDefaultTimeout(6000);
  p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/404|favicon/.test(m.text())) p.errors.push(m.text()); });
  await p.goto(`http://localhost:${port}/${query}`, { waitUntil: 'networkidle0' });
  p.press = (text, sel = 'button') => p.evaluate((t, s) => { const e = [...document.querySelectorAll(s)].find((x) => x.textContent.trim() === t && !x.disabled); if (!e) throw new Error('no button ' + t); e.click(); }, text, sel);
  p.has = (text) => p.evaluate((t) => document.body.innerText.includes(t), text);
  await p.waitForFunction(() => [...document.querySelectorAll('button')].some((e) => e.textContent.trim() === 'intents'));
  await p.press('intents'); await p.waitForFunction(() => window.__imap);
  await sleep(500);
  const r = await p.evaluate(() => window.__imap.nodeRect(window.__imap.idByName('Agent pipeline')));
  await p.mouse.click(r.x + 20, r.y + r.h / 2); await p.waitForSelector('.isp-open');
  p.panel = await p.$eval('.isp-chips', (e) => e.innerText);
  await p.click('.isp-open'); await p.waitForSelector('.c-page'); await sleep(250);
  return p;
}
const pageHtml = (p) => p.$eval('.c-page', (e) => e.outerHTML);
const row = (p, name) => p.evaluate((n) => { const e = [...document.querySelectorAll('.cx-row')].find((x) => x.querySelector('.cx-tt').textContent === n); return e && { text: e.innerText, y: e.getBoundingClientRect().top, index: [...e.parentElement.children].indexOf(e), key: e.dataset.row }; }, name);
const scroll = (p) => p.$eval('.c-page', (e) => e.scrollTop);

try {
  { // off
    const p = await open('');
    check('off: no button, filter, chat or tab', !(await p.$('.cx-btn, .cx-flt, .cx-chats, .cx-row, .cx-toast')) && !/message/.test(p.panel));
    fs.writeFileSync(path.join(profile, 'off.html'), await pageHtml(p));
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'off-page.html'), await pageHtml(p));
    await p.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true }))); await p.waitForSelector('.prefs-tabs');
    check('off: Settings has no Connectors tab', !(await p.$eval('.prefs-tabs', (e) => e.innerText)).includes('Connectors'));
    await shot(p, '0-off'); await p.close();
  }
  { // reading, replying in place
    const p = await open('?connectors=on', { height: 760 });
    const at0 = await row(p, '#office-move'), dm = await row(p, 'Priya Nair');
    check('conversations sit among the meetings, with first and last message', at0?.text.includes('Floor plan v3') && at0.text.includes('Jonas Reed: None from my side') && dm?.text.includes('Priya Nair: 要帶封箱膠帶嗎？'), at0);
    check('counts: the page, the side panel, Chats', await p.has('5 messages') && /5 messages/.test(p.panel) && (await p.$eval('.cx-chats', (e) => e.innerText)).replace(/\s+/g, ' ').includes('#office-move 2'), p.panel);
    check('new replies are marked', await p.has('new repl'));
    await shot(p, '1-page');
    await p.press('Priya Nair', '.cx-tt'); await sleep(150);
    check('opened: every message, each with a link; replies can be removed, yours not', await p.evaluate(() => { const li = [...document.querySelectorAll('.cx-lines li')]; return li.length === 3 && li.every((l) => l.querySelector('a[href^="https://"]')) && li.filter((l) => l.querySelector('.cx-x')).length === 2; }));
    await shot(p, '2-row-open');
    const y0 = await scroll(p), before = await row(p, 'Priya Nair');
    await p.press('Reply'); await sleep(100);
    const focused = await p.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    check('Reply: the box opens in the row and has the cursor; the row stays put', focused === 'Message' && Math.abs((await row(p, 'Priya Nair')).y - before.y) <= Math.abs(await scroll(p) - y0) + 0.5);
    const y1 = await scroll(p);
    await p.keyboard.type('要，'); await p.evaluate(() => { window.__cx.fake.say('DU1', '我也可以帶推車'); return window.__cx.later(31_000); }); await sleep(100); await p.keyboard.type('謝謝');
    check('a reply that comes in meanwhile: same text, cursor, place and scroll', await p.evaluate(() => { const t = document.activeElement; return t?.tagName === 'TEXTAREA' && t.value === '要，謝謝' && t.selectionStart === 4; })
      && await p.has('我也可以帶推車') && (await row(p, 'Priya Nair')).index === before.index && await scroll(p) === y1, await p.evaluate(() => ({ a: document.activeElement?.outerHTML.slice(0, 200), v: document.activeElement?.value, s: document.activeElement?.selectionStart, box: !!document.querySelector('.cx-cmp'), t: document.querySelector('.cx-body')?.innerText })));
    await shot(p, '3-reply');
    // the input method's keys
    const ime = (key, mods = {}) => p.evaluate((k, m) => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: k, keyCode: 229, isComposing: true, bubbles: true, cancelable: true, ...m })); }, key, mods);
    await ime('Enter', { metaKey: true }); await ime('Escape'); await sleep(80);
    check('Enter and Escape while choosing characters do nothing', await p.evaluate(() => document.activeElement?.value === '要，謝謝') && !(await p.$('.cx-pv')));
    await p.keyboard.type('sdft'); await sleep(50);
    check('letters typed in the box are not shortcuts', await p.evaluate(() => document.activeElement.value === '要，謝謝sdft') && !!(await p.$('.c-page')));
    for (let k = 0; k < 4; k++) await p.keyboard.press('Backspace');
    await p.keyboard.press('Escape'); await sleep(400);
    check('Escape closes only the box, the page stays, the draft is kept and marked', !(await p.$('.cx-cmp')) && !!(await p.$('.c-page')) && (await row(p, 'Priya Nair')).text.includes('Draft'));
    await p.press('Reply'); await sleep(100);
    check('…and is there when it opens again', await p.$eval('.cx-cmp textarea', (e) => e.value) === '要，謝謝');
    await p.keyboard.down('Meta'); await p.keyboard.press('Enter'); await p.keyboard.up('Meta'); await p.waitForSelector('.cx-pv');
    const sent = () => p.evaluate(() => window.__cx.fake.said.filter((m) => m.by === 'U0ME').length);
    const n0 = await sent(); await shot(p, '4-review');
    check('⌘Enter shows it once more: to whom, where, as whom; nothing is sent yet', (await p.$eval('.cx-cmp', (e) => e.innerText)).includes('Goes to Priya Nair on Slack, as you') && n0 === 2);
    const y2 = await scroll(p);
    await p.evaluate(() => { const b = [...document.querySelectorAll('.cx-cmp button')].find((x) => x.textContent === 'Send'); b.click(); b.click(); }); await p.waitForSelector('.cx-toast'); await sleep(200);
    check('Send, double-clicked: one message, in the same row, no jump', await sent() === n0 + 1 && (await row(p, 'Priya Nair')).text.includes('要，謝謝') && (await row(p, 'Priya Nair')).index === before.index && !(await p.$('.cx-cmp')) && Math.abs(await scroll(p) - y2) < 1);
    await p.evaluate(() => [...document.querySelectorAll('.cx-lines li')].find((l) => l.innerText.includes('封箱膠帶')).querySelector('.cx-x').click()); await sleep(150);
    await p.evaluate(() => window.__cx.later(31_000)); await sleep(100);
    check('Remove takes one reply off, and it stays off', !(await p.has('要帶封箱膠帶嗎')));
    await p.press('Stop'); await sleep(100);
    check('Stop says so', await p.has('Not taking in replies'));
    await p.press('Meetings'); check('filter: Meetings', !(await p.$('.cx-row')) && !!(await p.$('.c-ev'))); await p.press('Slack'); check('filter: Slack', !!(await p.$('.cx-row')) && !(await p.$('.c-ev:not(.cx-row)'))); await p.press('All');
    await p.press('Remove from intent'); await sleep(150);
    check('Remove from intent takes the row off', !(await row(p, 'Priya Nair')) && !!(await row(p, '#office-move')));
    check('no errors in the console', p.errors.length === 0, p.errors); await p.close();
  }
  { // a new message
    const p = await open('?connectors=new');
    const y = await p.$eval('.c-grid', (e) => e.getBoundingClientRect().top);
    await p.press('Message'); await p.waitForSelector('.cx-pick input'); await sleep(100);
    check('Message opens over the page: nothing moves', await p.$eval('.c-grid', (e) => e.getBoundingClientRect().top) === y);
    await p.type('.cx-pick input', 'jon'); await p.waitForSelector('.cx-hits button'); await shot(p, '5-new-to');
    check('to: found by a few letters', (await p.$eval('.cx-hits', (e) => e.innerText)).trim() === 'Jonas Reed');
    await p.keyboard.press('Enter'); await sleep(80); await p.keyboard.type('Is Friday fine?'); await sleep(450);
    check('Enter picks, and the cursor is in the text', await p.evaluate(() => document.activeElement?.tagName === 'TEXTAREA' && document.activeElement.value === 'Is Friday fine?'));
    await p.evaluate(() => window.__cx.fail('scope', { needed: ['chat:write'] }));
    await p.press('Review'); await p.waitForSelector('.cx-pv'); await p.press('Send'); await p.waitForSelector('.cx-cmp .cx-err');
    check('a missing permission: says which, keeps the text', (await p.$eval('.cx-cmp', (e) => e.innerText)).includes('Slack needs one more permission: chat:write.') && await p.$eval('.cx-cmp textarea', (e) => e.value) === 'Is Friday fine?');
    await shot(p, '6-missing-permission');
    await p.evaluate(() => { window.__cx.down('offline'); window.__cx.fail('offline', { sent: 'unknown' }); });
    await p.evaluate(() => { window.__cx.down(null); window.__cx.fake.findSent = async () => { throw new Error('x'); }; });
    await p.press('Review'); await p.waitForSelector('.cx-pv'); await p.press('Send'); await p.waitForFunction(() => /Checking whether/.test(document.querySelector('.cx-cmp')?.innerText ?? ''));
    check('no answer: says it is checking, and offers no Send', !(await p.$eval('.cx-cmp', (e) => e.innerText)).match(/\bSend\b|Review/)); await shot(p, '7-checking');
    await p.press('Discard'); await sleep(150);
    check('Discard closes the box and leaves nothing', !(await p.$('.cx-cmp')) && await p.evaluate(() => window.__cx.service.view().drafts.length === 0));
    await p.press('Message'); await p.waitForSelector('.cx-pick input'); await p.focus('.cx-pick input'); await p.keyboard.type('#off'); await p.waitForSelector('.cx-hits button'); await p.keyboard.press('Enter'); await sleep(80); await p.keyboard.type('half a thou');
    await p.press('Close'); await sleep(200); await p.evaluate(() => document.querySelector('.f-back').click()); await sleep(200);
    check('leaving the page keeps the draft', await p.evaluate(() => window.__cx.service.view().drafts[0]?.text === 'half a thou'));
    check('no errors in the console', p.errors.length === 0, p.errors); await p.close();
  }
  { // a Mac that isn't connected
    const p = await open('?connectors=nokey');
    check('not connected here: rows with time and link, and what to do', await p.has('Connect Slack on this Mac to read') && !(await p.has('Floor plan')));
    await p.click('.cx-tt'); await sleep(100);
    check('…opened: every message still has its link, Reply is off', await p.evaluate(() => document.querySelectorAll('.cx-lines a[href^="https://"]').length >= 2 && [...document.querySelectorAll('.cx-act button')].find((b) => b.textContent === 'Reply').disabled)); await shot(p, '8-not-connected');
    await p.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true }))); await p.waitForSelector('.prefs-tabs'); await p.press('Connectors'); await p.waitForSelector('.cx-key input'); await shot(p, '9-settings');
    await p.type('.cx-key input', 'abc'); await p.press('Connect'); await p.waitForSelector('.cx-st.ok');
    check('Settings: connect with a key; the field is empty afterwards', await p.has('Signed in as me, in Northwind') && !(await p.$('.cx-key'))); await p.close();
  }
  // ── second review ──
  const box = (p) => p.$eval('.cx-cmp', (c) => ({ value: c.querySelector('textarea')?.value ?? null, text: c.innerText })).catch(() => null);
  const mine = (p) => p.evaluate(() => window.__cx.fake.said.filter((m) => m.by === 'U0ME').map((m) => m.text));
  const compose = async (p, who, text) => { await p.press('Message'); await p.waitForSelector('.cx-pick input'); await p.focus('.cx-pick input'); await p.keyboard.type(who); await p.waitForSelector('.cx-hits button'); await p.keyboard.press('Enter'); await sleep(80); await p.keyboard.type(text); await sleep(400); };
  const send = async (p) => { await p.press('Review'); await p.waitForSelector('.cx-pv'); await p.press('Send'); await sleep(300); };
  const go = async (p, name) => { await p.evaluate(() => document.querySelector('.f-back').click()); await sleep(400); const r = await p.evaluate((n) => window.__imap.nodeRect(window.__imap.idByName(n)), name); await p.mouse.click(r.x + 20, r.y + r.h / 2); await p.waitForSelector('.isp-open'); await sleep(200); await p.click('.isp-open'); await p.waitForSelector('.c-page'); await sleep(300); };
  const reply = async (p) => { if (!(await p.$('.cx-act'))) await p.press('Priya Nair', '.cx-tt'); await sleep(100); await p.press('Reply'); await sleep(100); };
  const retype = async (p, text) => { await p.evaluate(() => { const t = document.querySelector('.cx-cmp textarea'); t.focus(); t.select(); }); await p.keyboard.type(text); await sleep(400); };
  { // no answer, and found later while the box is still open
    const p = await open('?connectors=new'); await compose(p, 'jon', 'Is Friday fine?');
    await p.evaluate(() => { window.__cx.fail('offline', { sent: 'unknown', landed: true }); window.__find = window.__cx.fake.findSent; window.__cx.fake.findSent = async () => { throw new Error('x'); }; });
    await send(p); const checking = await box(p);
    await p.evaluate(() => { window.__cx.fake.findSent = window.__find; return window.__cx.later(120_000); }); await sleep(300);
    check('found while its box is open: the box closes and says it was sent', /Checking whether/.test(checking?.text) && !(await box(p)) && await p.has('Sent to Jonas Reed') && !!(await row(p, 'Jonas Reed')), await box(p));
    await compose(p, 'jon', 'A brand new message'); await send(p);
    check('…and the next message really goes out', JSON.stringify(await mine(p)) === JSON.stringify(['Is Friday fine?', 'A brand new message']), await mine(p));
    check('no errors in the console', p.errors.length === 0, p.errors); await p.close();
  }
  { // one conversation on two pages: the intent's and its parent's
    const p = await open('?connectors=on'); const parent = (await p.$eval('.c-crumb', (e) => e.innerText)).split(/[\/›→]/).map((x) => x.trim()).filter(Boolean).at(-1);
    await reply(p); await p.keyboard.type('v1'); await sleep(400); await p.press('Close');
    await go(p, parent); await reply(p); const there = (await box(p))?.value; await retype(p, 'v2, longer'); await p.press('Close');
    await go(p, 'Agent pipeline'); await reply(p);
    check('a draft edited on the parent page is the same draft on the child page', there === 'v1' && (await box(p))?.value === 'v2, longer', [there, await box(p)]);
    await p.press('Close'); await go(p, parent); await reply(p); await send(p); await go(p, 'Agent pipeline'); await reply(p);
    check('sent from the parent page: the child page opens an empty box', (await box(p))?.value === '', await box(p));
    await retype(p, 'next reply'); await send(p);
    check('…and what is written there goes out', (await mine(p)).slice(-2).join('|') === 'v2, longer|next reply', await mine(p));
    check('no errors in the console', p.errors.length === 0, p.errors); await p.close();
  }
  { // the row is folded while its reply is on its way
    const p = await open('?connectors=on'); await reply(p); await p.keyboard.type('slow one'); await sleep(400);
    await p.evaluate(() => { const s = window.__cx.fake.send; window.__cx.fake.send = async (...a) => { await new Promise((r) => { window.__go = r; }); return s(...a); }; });
    await send(p); await p.press('Priya Nair', '.cx-tt'); await sleep(100); const folded = !(await box(p));
    await p.evaluate(() => window.__go()); await sleep(300); const toast = await p.has('Sent to Priya Nair'); await p.press('Priya Nair', '.cx-tt'); await sleep(150);
    check('a row folded while its reply goes out: says it was sent, and leaves no empty box', folded && toast && !(await box(p)) && (await mine(p)).at(-1) === 'slow one', [folded, toast, await box(p)]);
    check('no errors in the console', p.errors.length === 0, p.errors); await p.close();
  }
  { // the draft can't be written to disk
    const p = await open('?connectors=on'); await reply(p);
    await p.evaluate(() => { window.__save = window.ycal.connectorsSaveDraft; window.ycal.connectorsSaveDraft = async () => ({ ok: false, error: 'disk full' }); });
    await p.keyboard.type('only here'); await p.press('Close'); await sleep(200); await p.press('Reply'); await sleep(100); const again = (await box(p))?.value;
    await p.evaluate(() => { window.ycal.connectorsSaveDraft = window.__save; }); await p.press('Close'); await sleep(100); await p.press('Reply'); await sleep(500);
    check('a draft that could not be saved is still there, and is saved once it can be', again === 'only here' && (await box(p))?.value === 'only here' && await p.evaluate(() => window.__cx.service.view().drafts[0]?.text === 'only here'), again);
    // ⌘Enter held down
    const n = (await mine(p)).length; await p.focus('.cx-cmp textarea'); await p.keyboard.down('Meta'); await p.keyboard.down('Enter'); await p.waitForSelector('.cx-pv'); await sleep(100);
    for (let k = 0; k < 5; k++) { await p.keyboard.down('Enter'); await sleep(30); } await p.keyboard.up('Enter'); await p.keyboard.up('Meta'); await sleep(200);
    check('⌘Enter held down stops at the review', (await mine(p)).length === n && !!(await p.$('.cx-pv')));
    await p.keyboard.press('Enter'); await sleep(300); check('…a new press of Enter sends', (await mine(p)).length === n + 1);
    check('no errors in the console', p.errors.length === 0, p.errors); await p.close();
  }
  { // the account while a message is being checked
    const p = await open('?connectors=new'); await compose(p, 'jon', 'Is Friday fine?');
    await p.evaluate(() => { window.__cx.fail('offline', { sent: 'unknown' }); window.__cx.fake.findSent = async () => { throw new Error('x'); }; }); await send(p); await p.press('Close');
    await p.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true }))); await p.waitForSelector('.prefs-tabs'); await p.press('Connectors'); await sleep(150); await p.press('Disconnect this Mac'); await sleep(150);
    check('Disconnect while a message is being checked: says why not, and stays connected', await p.has('A message is still being sent or checked') && await p.evaluate(() => window.__cx.fake.hasKey())); await shot(p, '11-pending'); await p.close();
  }
  { const p = await open('?connectors=on&theme=dark'); await p.click('.cx-tt'); await sleep(200); await p.press('Reply'); await sleep(200); await shot(p, '10-dark'); check('dark mode draws', p.errors.length === 0, p.errors); await p.close(); }
} finally { await browser.close(); await server.close(); fs.rmSync(profile, { recursive: true, force: true }); }
done();
