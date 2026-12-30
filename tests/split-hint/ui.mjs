// npm run test:split-hint-ui: the note page's proposal to cut a recording in
// two, in the REAL renderer (browser harness, fictional data) under headless
// Chrome: nothing is cut before it is confirmed, "不用" stays, and the way back.
// Needs Chrome and puppeteer-core, like test:notes-markdown-ui. SHOTS=<dir>
// also writes screenshots.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, checker } from '../intents/store-harness.mjs';

const T = checker(), eq = (name, got, want) => T.check(name, JSON.stringify(got) === JSON.stringify(want), got);
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
const port = 5317; process.env.HARNESS_PORT = String(port);
const server = await createServer({ configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'error' });
await server.listen();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-split-ui-'));
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, userDataDir: profile });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), shots = process.env.SHOTS;
try {
  const open = async (query) => {
    const p = await browser.newPage(); await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: shots ? 2 : 1 });
    const said = [], errors = []; p.on('pageerror', (e) => errors.push(e.message));
    const o = { p, said, errors, accept: true };
    p.on('dialog', async (d) => { said.push(d.message()); await (o.accept ? d.accept() : d.dismiss()); });
    await p.goto(`http://localhost:${port}/?${query}`, { waitUntil: 'networkidle0' });
    o.press = async (text, within = 'body') => { await p.evaluate((t, w) => { const b = [...document.querySelectorAll(`${w} button`)].find((e) => e.textContent.trim().toLowerCase() === t.toLowerCase()); if (!b) throw new Error(`no button ${t}`); b.click(); }, text, within); await sleep(150); };
    o.shot = async (name) => { if (shots) await p.screenshot({ path: path.join(shots, `${name}.png`) }); };
    o.text = (sel) => p.$eval(sel, (e) => e.innerText).catch(() => null);
    o.rows = () => p.evaluate(async () => (await window.ycal.notesList()).notes.length);
    await o.press('Notes');
    const first = await p.evaluate(async () => (await window.ycal.notesList()).notes[0].title);
    await p.evaluate((t) => [...document.querySelectorAll('.b-left button')].find((e) => e.textContent.includes(t)).click(), first);
    await p.waitForFunction((t) => document.querySelector('.nt-title')?.textContent === t, {}, first); await sleep(200);
    return o;
  };
  const a = await open('split=1'), title = await a.text('.nt-title'), n = await a.rows();
  T.check('the line: where, and whose the rest would be', /這份可能有兩場，建議從 38:31 切開，後半段歸「Ada \/ Bo 1:1」。/.test(await a.text('.nt-split')), await a.text('.nt-split'));
  await a.shot('1-reminder');
  await a.press('切開', '.nt-split');
  eq('切開 only opens the times to look at', [await a.rows(), await a.p.$$eval('.nt-split-form input', (l) => l.map((i) => i.value))], [n, ['38:31', '1:19:26']]);
  T.check('what comes after the second part is said to stay in the original only', /1:19:26 之後的部分不放進任何一份/.test(await a.text('.nt-split-form')));
  T.check('…and that corrections after the cut mostly stay behind, with a copy kept', /改過的逐字稿，多半帶不到第二份；帶不過去的會另存一份/.test(await a.text('.nt-split-form')));
  T.check('…and what the user wrote for both stays with the first', /你自己改寫的摘要、決議、待辦和講者名字，會原樣留在/.test(await a.text('.nt-split-form')));
  await a.shot('2-confirm');
  const type = async (i, v) => { const el = (await a.p.$$('.nt-split-form input'))[i]; await el.click({ clickCount: 3, count: 3 }); await el.type(v); };
  await type(0, '38:7x'); eq('a time that is none: can\'t be confirmed', await a.p.$eval('.nt-split-go .primary', (b) => b.disabled), true);
  await type(0, '38:31');
  await a.press('確定切開'); await sleep(500);
  eq('cut: two notes, and the line is gone', [await a.rows(), await a.text('.nt-split')], [n + 1, null]);
  T.check('the first note can be joined again', await a.p.$$eval('.nt-status-actions button', (l) => l.some((b) => b.textContent === '還原成一份')));
  await a.shot('3-after');
  a.accept = false; await a.press('Delete', '.nt-status-actions');
  T.check('deleting a part says that the whole recording stays', /The whole recording.*stays on this Mac/.test(a.said.at(-1)), a.said);
  if (shots) {   // the system's own dialog can't be photographed: its words, in a box of the test's
    await a.p.evaluate((t) => { const d = document.createElement('div'); d.id = 'shot'; d.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#0005;display:grid;place-items:center'; const b = document.createElement('div'); b.style.cssText = 'width:440px;padding:22px;border-radius:12px;background:#f4f4f4;color:#111;font:14px/1.5 -apple-system;white-space:pre-wrap;box-shadow:0 12px 40px #0006'; b.textContent = t; const r = document.createElement('div'); r.style.cssText = 'margin-top:18px;text-align:right'; r.textContent = '[ Cancel ]   [ OK ]'; b.append(r); d.append(b); document.body.append(d); }, a.said.at(-1));
    await a.shot('4-delete'); await a.p.evaluate(() => document.getElementById('shot').remove());
  }
  a.accept = true; await a.press('還原成一份'); await sleep(400);
  eq('undone: one note again, and it is not proposed again', [await a.rows(), await a.text('.nt-title'), await a.text('.nt-split')], [n, title, null]);
  // From the second part's note, too: the first is the one that is left.
  const go = async (o, t) => { await o.p.evaluate((x) => [...document.querySelectorAll('.b-left button')].find((e) => e.textContent.includes(x)).click(), t); await sleep(300); };
  const e = await open('split=later'); await e.press('切開', '.nt-split'); await e.press('確定切開'); await sleep(500);
  T.check('cut, but not finished yet: said', e.said.some((x) => /還沒切完[^]*goes on with it by itself/.test(x) && !/已切開/.test(x)), e.said);
  await go(e, 'Ada / Bo 1:1'); eq('…the second part is open', await e.text('.nt-title'), 'Ada / Bo 1:1');
  await e.press('還原成一份'); await sleep(500);
  eq('undone from the second part: its row is gone, the first is open', [await e.rows(), await e.text('.nt-title'), await e.p.$$eval('.b-left button', (l) => l.some((x) => x.textContent.includes('Ada / Bo 1:1')))], [n + 1, title, false]);   // + the newer one
  // Another note is opened while the cut is under way.
  const names = await a.p.evaluate(async () => (await window.ycal.notesList()).notes.map((x) => x.title)), elsewhere = names.find((x) => x !== title);
  const f = await open('split=1'); await f.press('切開', '.nt-split'); await f.press('確定切開'); await go(f, elsewhere); await sleep(500);
  eq('another note opened meanwhile: it stays open', [await f.rows(), await f.text('.nt-title')], [n + 1, elsewhere]);
  const g = await open('split=refused'); await g.press('切開', '.nt-split'); await g.press('確定切開'); await go(g, elsewhere); await sleep(500);
  T.check('…and a refusal is said all the same', g.said.some((x) => x.includes(title) && /沒有切開：Drive can't be asked/.test(x)), g.said);
  const h = await open('split=refused'); await h.press('不用', '.nt-split'); await sleep(200);
  T.check('不用 that could not be kept: said as that, not as a cut that failed', /這行提醒沒有收掉：ENOSPC/.test(await h.text('.nt-split')) && !/沒有切開/.test(await h.text('.nt-split')), await h.text('.nt-split'));
  const b = await open('split=1'); await b.press('不用', '.nt-split'); await sleep(200);
  eq('不用: gone, nothing cut', [await b.text('.nt-split'), await b.rows()], [null, n]);
  const c = await open('split=refused'); await c.press('切開', '.nt-split'); await c.press('確定切開'); await sleep(500);
  T.check('refused: said on the page, and it can be tried again', /沒有切開：Drive can't be asked/.test(await c.text('.nt-split')) && await c.rows() === n, await c.text('.nt-split'));
  const d = await open('x=1'); eq('no proposal, no line', await d.text('.nt-split'), null);
  eq('no errors on the page', [a, b, c, d, e, f, g, h].flatMap((x) => x.errors), []);
} finally { await browser.close(); await server.close(); fs.rmSync(profile, { recursive: true, force: true }); }
T.done();
