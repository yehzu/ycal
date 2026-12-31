// Notes split by intent in the REAL renderer (browser harness, fictional
// data, the real splitter around a fake model), driven by headless Chrome.
// Needs Chrome and puppeteer-core, like tests/intents/panel-ui.mjs:
//   npm run test:intent-split-ui      (SHOTS=/dir also saves pictures)
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
const port = 5297; process.env.HARNESS_PORT = String(port);
const server = await createServer({ configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'error' });
await server.listen();
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-split-ui-')) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, d) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}${d === undefined ? '' : `\n  ${JSON.stringify(d)}`}`); } };
try {
  const open = async (q) => {
    const p = await browser.newPage(); await p.setViewport({ width: 1500, height: 1000 });
    p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
    await p.goto(`http://localhost:${port}/${q}`, { waitUntil: 'networkidle0' }); await sleep(900);
    p.click2 = (sel, text) => p.evaluate((s, t) => { const e = [...document.querySelectorAll(s)].find((x) => !t || x.textContent.trim().startsWith(t)); if (!e) throw new Error(`no ${s} "${t}"`); e.click(); }, sel, text).then(() => sleep(450));
    p.texts = (sel) => p.evaluate((s) => [...document.querySelectorAll(s)].map((x) => x.innerText.replace(/\s+/g, ' ').trim()), sel);
    p.shot = (n) => process.env.SHOTS && p.screenshot({ path: path.join(process.env.SHOTS, `${n}.png`) });
    p.map = async () => { await p.click2('button', 'intents'); await sleep(900); };
    p.node = async (name) => { const r = await p.evaluate((n) => window.__imap.nodeRect(window.__imap.idByName(n)), name); await p.mouse.click(r.x + 20, r.y + r.h / 2); await sleep(400); };
    p.page = async (name) => { await p.map(); await p.node(name); await p.click2('.isp-open'); await sleep(500); };
    return p;
  };

  const off = await open('');
  await off.map(); await off.node('Agent pipeline');
  check('OFF: no switch, no marks, no "What belongs here"', (await off.texts('.isp-fmt, .imap .fmt, .imap .xc, .isp-chip.xc')).length === 0 && !(await off.texts('.isp-l')).some((t) => /what belongs here/i.test(t)));
  await off.click2('.isp-open');
  check('OFF: the page has no split part of any kind', (await off.texts('.c-x, .c-split, .c-un, .c-x-toast')).length === 0 && !off.errors.length, off.errors);
  await off.close();

  const p = await open('?split=on');
  await p.map(); await p.node('Standups'); await p.shot('map-format');
  check('map: the format is marked, intents show their number of parts', (await p.texts('.imap .fmt')).length === 1 && (await p.texts('.imap .xc')).sort().join() === '¶1,¶1,¶1', await p.texts('.imap .xc'));
  check('panel: the switch is on', await p.$eval('.isp-fmt [role=switch]', (e) => e.getAttribute('aria-checked') === 'true'));
  const undo = () => p.evaluate(() => window.ycal.intentsHistory().then((r) => r.history.entries.length));
  const before = await undo();
  await p.click2('.isp-fmt [role=switch]');
  check('switch off: its meetings’ parts are gone everywhere, and it is no history step', (await p.texts('.imap .fmt, .imap .xc')).length === 0 && await undo() === before);
  await p.click2('.isp-fmt [role=switch]');
  await p.click2('.isp-open'); await sleep(500); await p.shot('page-format');
  const lines = await p.texts('.c-split');
  check('format page: split / failed / not yet read differently', lines.some((t) => /^Split into Agent pipeline 1 .*1 not sorted/.test(t)) && lines.some((t) => /couldn’t be split: claude didn’t answer in time.*Try again/.test(t)) && lines.some((t) => /Not split by intent yet.*Split notes/.test(t)), lines);
  check('format page: not sorted is above To do; Decisions and To do are still there', (await p.texts('.c-grid aside h4')).join().toLowerCase() === 'next,not sorted,decisions,to do', await p.texts('.c-grid aside h4'));
  await p.click2('.c-split.bad .f-lnk', 'Try again'); await sleep(600);
  check('Try again: split now', !(await p.texts('.c-split')).some((t) => /couldn’t/.test(t)));
  await p.click2('.c-split .f-lnk', 'Split notes'); await sleep(600);
  check('Split notes: an older meeting is split on request', !(await p.texts('.c-split')).some((t) => /Not split/.test(t)));
  await p.evaluate(() => [...document.querySelectorAll('.c-un li')].find((e) => e.textContent.startsWith('Vendor')).querySelector('button').click()); await sleep(300);
  await p.shot('picker');
  check('File under…: no format in the list', !(await p.texts('.f-menu-it')).includes('Standups') && (await p.texts('.f-menu-it'))[0].startsWith('Not sorted'));
  await p.click2('.f-menu-it', 'Juniper team');
  check('filed: it leaves Not sorted, with an Undo', !(await p.texts('.c-un li')).some((t) => t.startsWith('Vendor')) && (await p.texts('.c-x-toast'))[0].startsWith('Moved to Juniper team'));
  await p.click2('.c-x-toast button', 'Undo');
  check('Undo: it is back', (await p.texts('.c-un li')).some((t) => t.startsWith('Vendor')));
  await p.close();

  const w = await open('?split=on');
  await w.map(); await w.node('Standups');
  check('a format has no "What belongs here": nothing is filed under it', !(await w.texts('.isp-l')).some((t) => /what belongs here/i.test(t)));
  const steps = () => w.evaluate(() => window.ycal.intentsHistory().then((r) => r.history.entries.length)), had = await steps();
  await w.node('Compass'); await w.click2('.isp-add', 'Say what belongs here');
  await w.keyboard.type('Demos and customers'); await w.keyboard.down('Meta'); await w.keyboard.press('Enter'); await w.keyboard.up('Meta'); await sleep(500); await w.shot('panel-hint');
  check('What belongs here: typed in the panel, kept, and no history step', (await w.texts('.isp-v')).includes('Demos and customers') && await steps() === had && !w.errors.length, await w.texts('.isp-v'));
  await w.close();

  const g = await open('?split=on');
  await g.page('Compass'); await g.shot('page-goal');
  const row = async () => (await g.texts('.c-x'));
  check('goal page: only the lines about it, from which meeting', (await row()).length === 1 && /Compass demo/.test((await row())[0]) && /from Standup/.test((await row())[0]) && /Move the Compass demo invite/.test((await row())[0]) && !/Payments|lunch/.test((await row())[0]), await row());
  await g.click2('.c-x-mv'); await g.click2('.f-menu-it', 'Team adoption');
  check('moved away: gone from here', (await row()).length === 0);
  await g.close();

  const a = await open('?split=on');
  await a.page('Team adoption');
  await a.click2('.c-x-mv'); await a.click2('.f-menu-it', 'Agent pipeline');
  await a.evaluate(() => window.ycal.intentSplitRun('standup_17')); await sleep(300);
  await a.click2('.f-back'); await a.node('Agent pipeline'); await a.click2('.isp-open'); await sleep(500);
  check('split again: the moved part stays moved, and says so', (await a.texts('.c-x')).some((t) => /Rollout to Payments/.test(t) && /moved here by you/.test(t)), await a.texts('.c-x'));
  await a.click2('.c-x-src');
  check('back to the meeting: its note opens', (await a.texts('.nt-title, h1')).some((t) => /Standup/.test(t)));
  check('no page errors', !a.errors.length, a.errors);
  await a.close();

  const r = await open('?split=on');
  // Moved, then summarized again in other words — before this window has read the note.
  await r.evaluate(() => { window.__split.move('standup_17', 'Rollout to Payments', 'studio-agents'); window.__split.reword('standup_17', 'Rollout to Payments starts Monday', 'Payments gets it on Monday'); });
  await r.page('Standups');
  await r.shot('page-lost');
  check('a correction the new note has no text for is said, not dropped', (await r.texts('.c-split.bad')).some((t) => /You had filed “Rollout to Payments” under Agent pipeline, but the note no longer has that text/.test(t)) && (await r.texts('.c-split')).some((t) => /the note has changed since/.test(t)), await r.texts('.c-split'));
  await r.click2('.c-split.bad .f-lnk', 'Dismiss');
  check('Dismiss: only then is it gone', !(await r.texts('.c-split.bad')).some((t) => /You had filed/.test(t)));
  await r.close();

  const n = await open('?split=on');
  await n.evaluate(() => window.__split.add('standup_18', 'Call the Compass landlord'));
  await n.page('Standups');
  await n.evaluate(() => [...document.querySelectorAll('.c-un li')].find((e) => e.textContent.includes('landlord')).querySelector('button').click()); await sleep(300);
  await n.click2('.f-menu-it', 'Reporting to Chair');
  await n.click2('.f-back'); await n.node('Reporting to Chair');
  check('a line added after the split, filed by hand: on the panel…', (await n.texts('.isp-chip.xc')).join() === '¶ 1 excerpt', await n.texts('.isp-chip'));
  await n.click2('.isp-open'); await sleep(500);
  check('…and on the page it was filed to', (await n.texts('.c-x')).some((t) => /landlord/.test(t)), await n.texts('.c-x'));
  await n.close();

  // Neither is a failure: no red line, no Try again.
  const z = await open('?split=on');
  await z.evaluate(() => { window.__split.answerNext('{"parts":[]}'); return window.ycal.intentSplitRun('standup_16'); });
  await z.page('Standups'); await z.shot('page-nothing');
  check('the model finds no parts: said plainly, no Try again', (await z.texts('.c-split')).some((t) => /^Split: no part is about one of your other intents\. Changed them since\? Split again$/.test(t)) && !(await z.texts('.c-split')).some((t) => /Try again|couldn’t/.test(t)), await z.texts('.c-split'));
  await z.evaluate(() => window.__split.block(true)); await z.click2('.c-split .f-lnk', 'Split again');
  check('its file can’t be written yet: says so', (await z.texts('.c-x-toast')).some((t) => /still syncing/.test(t)), await z.texts('.c-x-toast'));
  await z.evaluate(async () => { window.__split.block(false); const ids = (await window.ycal.intentsGet()).intents; const all = [...new Set(Object.keys(ids.entries).filter((k) => k.startsWith('i|')).map((k) => k.split('|')[1]))].filter((id) => id !== 'standups'); await window.ycal.intentsCommand({ type: 'move', id: 'standups', parent: null }); for (const id of all) await window.ycal.intentsCommand({ type: 'archive', id, archived: true }); });
  await sleep(600); await z.shot('page-no-intents');
  check('no other intent: says that, and offers nothing to press', (await z.texts('.c-split')).length > 0 && (await z.texts('.c-split')).every((t) => t === 'Not split by intent: there is no other intent to file its parts under yet.'), await z.texts('.c-split'));
  await z.close();

  // In the note itself.
  const v = await open('?split=on');
  await v.page('Compass'); await v.click2('.c-x-src'); await sleep(500); await v.shot('note-from-part');
  const sp = () => v.evaluate(() => { const e = document.querySelector('.nt-sp'); const lit = e?.querySelector('.lit'); const r = lit?.getBoundingClientRect(); return { line: e?.querySelector('.nt-sp-line').innerText.replace(/\s+/g, ' '), open: e?.querySelector('.nt-fold-b').getAttribute('aria-expanded'), lit: lit?.innerText.replace(/\s+/g, ' '), onScreen: !!r && r.top > 0 && r.bottom < innerHeight, parts: [...(e?.querySelectorAll('.nt-sp-p') ?? [])].map((x) => x.innerText.replace(/\s+/g, ' ')) }; });
  const from = await sp();
  check('opened from a part: the note unfolds By intent, and that part is on screen and marked', from.open === 'true' && /Compass demo/.test(from.lit) && from.onScreen, from);
  check('it says where every part went, the not sorted ones too', /Team adoption 1 Compass 1 · 1 not sorted/.test(from.line) && from.parts.length === 3 && from.parts.some((t) => /Team lunch/.test(t)), from);
  await v.evaluate(() => [...document.querySelectorAll('.nt-sp-p')].find((e) => e.textContent.includes('Team lunch')).querySelector('.c-x-mv').click()); await sleep(300);
  await v.click2('.f-menu-it', 'Juniper team');
  const moved = await sp();
  check('filed from the note: there, and it says by whom and from where', moved.parts.some((t) => /Juniper team.*Team lunch.*Filed by you; the split had it under Not sorted ?Undo/.test(t)) && (await v.texts('.c-x-toast'))[0]?.startsWith('Moved to Juniper team'), moved);
  await v.click2('.nt-sp-was .f-lnk', 'Undo');
  check('Undo: back to not sorted', !(await sp()).parts.some((t) => /Filed by you/.test(t)));
  await v.click2('.nt-sp .f-tag', 'Compass');
  check('a tag opens its intent', (await v.texts('h1')).some((t) => /Compass/.test(t)), await v.texts('h1'));
  await v.close();

  const o = await open('?split=on');
  await o.page('Standups');
  await o.evaluate(() => [...document.querySelectorAll('.c-tt')].filter((e) => e.textContent.startsWith('Standup'))[2].click()); await sleep(500); await o.shot('note-failed');
  check('a note that couldn’t be split says so, folded away or not, with Try again', /couldn’t be split: claude didn’t answer in time\. Try again/.test((await o.texts('.nt-sp-line')).join()) && (await o.texts('.nt-sp button.nt-fold-b')).length === 0, await o.texts('.nt-sp-line'));
  await o.click2('.nt-sp-line .f-lnk', 'Try again'); await sleep(600);
  check('…and then shows its parts, folded', (await o.texts('.nt-sp button.nt-fold-b')).join() !== '' && await o.$eval('.nt-sp .nt-fold-b', (e) => e.getAttribute('aria-expanded')) === 'false');
  await o.close();

  // A note shown from its full text, as real ones are.
  const t = await open('?split=on');
  await t.page('Agent pipeline'); await t.click2('.c-x-src'); await sleep(500); await t.shot('note-markdown');
  const place = await t.evaluate(() => ({ md: !!document.querySelector('.nt-doc .nt-md'), folds: [...document.querySelectorAll('.nt-folds > section')].map((e) => e.dataset.section), lit: document.querySelector('.nt-sp .lit')?.innerText, open: [...document.querySelectorAll('.nt-folds .nt-fold-b')].map((e) => e.getAttribute('aria-expanded')) }));
  check('a note shown from its full text: By intent comes first of the folded lines, and only it is open', place.md && place.folds[0] === 'split' && place.folds.includes('decisions') && /Eval harness/.test(place.lit) && place.open[0] === 'true' && place.open.slice(1).every((x) => x === 'false'), place);
  await t.close();

  // Switched off, the note page of a FORMAT meeting that WAS split is, byte for byte, the page without the line.
  for (const [id, what] of [['Agent pipeline', 'from its full text'], ['Compass', 'from its lists']]) {
    const y = await open('?split=on');
    await y.page(id); await y.click2('.c-x-src'); await sleep(3000);   // the mark has gone
    const [on, off2, line] = await y.evaluate(async () => {
      const doc = document.querySelector('.nt-doc'), line = !!doc.querySelector('.nt-sp');
      const bare = doc.cloneNode(true); bare.querySelector('.nt-sp')?.remove();
      window.__split.turn(false); await new Promise((r) => setTimeout(r, 300));
      return [bare.outerHTML, document.querySelector('.nt-doc').outerHTML, line];
    });
    check(`switched off: a split note (${what}) has no By intent line and nothing else is different`, line && on === off2 && !/nt-sp|c-split|By intent/.test(off2));
    await y.close();
  }

  for (const [q, what] of [['', 'OFF'], ['?split=on', 'a meeting under an ordinary intent']]) {
    const x = await open(q);
    await x.click2('button', 'notes'); await sleep(400);
    await x.evaluate(() => [...document.querySelectorAll('button, .f-ttl')].find((e) => /Compass × Juniper sync/.test(e.textContent))?.click()); await sleep(600);
    check(`${what}: the note has no By intent`, (await x.texts('.nt-title')).join().includes('Compass') && (await x.texts('.nt-sp')).length === 0, await x.texts('.nt-title'));
    await x.close();
  }

  if (process.env.SHOTS) { const d = await open('?split=on&theme=dark'); await d.page('Standups'); await d.shot('page-format-dark'); await d.close(); }
} finally { await browser.close(); await server.close(); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
