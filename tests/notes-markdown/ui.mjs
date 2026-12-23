// The note's full text and grouped action items in the REAL renderer
// (browser harness, fictional data), driven by headless Chrome — what the
// pure tests can't reach: the sanitizer, editing, and that a tick in one
// place shows in the others.
// Needs Chrome and puppeteer-core (not a dependency), like test:intents-ui:
//   npm i --no-save puppeteer-core   (or PUPPETEER_MODULE=/abs/path/to/puppeteer-core)
//   npm run test:notes-markdown-ui
// Isolated: a temp Chrome profile, the harness's in-memory stub — no app data.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, checker } from '../intents/store-harness.mjs';

const T = checker();
const eq = (name, got, want) => T.check(name, JSON.stringify(got) === JSON.stringify(want), got);
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
const port = 5298;
process.env.HARNESS_PORT = String(port);
const server = await createServer({ configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'error' });
await server.listen();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-notes-ui-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, userDataDir: profile,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const p = await browser.newPage(); await p.setViewport({ width: 1500, height: 1100 });
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle0' });
  const overlay = () => p.evaluate(async () => (await window.ycal.notesGetOverlay()).notes.rhapsody ?? {});
  const press = (text, within = 'body') => p.evaluate((t, w) => { const b = [...document.querySelector(w).querySelectorAll('button')].find((e) => e.textContent.trim().toLowerCase() === t.toLowerCase()); if (!b) throw new Error('no button ' + t); b.click(); }, text, within).then(() => sleep(120));
  const openNote = async (title) => {
    await press('Notes');
    await p.evaluate((t) => [...document.querySelectorAll('.b-left button')].find((e) => e.textContent.includes(t)).click(), title);
    await p.waitForFunction((t) => document.querySelector('.nt-title')?.textContent === t, {}, title); await sleep(150);
  };
  const heads = () => p.$$eval('.nt-doc .nt-section-h > span:first-child', (els) => els.map((e) => e.textContent));
  // Folded lines: name, count, open or not — and whether what is in it can be seen.
  const folds = (root = '.nt-doc') => p.$$eval(`${root} .nt-fold`, (els) => els.map((e) => { const b = e.querySelector('.nt-fold-b'), open = b.getAttribute('aria-expanded') === 'true'; if (open !== e.querySelector('.nt-fold-c').getClientRects().length > 0) throw new Error('open but not seen, or the other way round'); return [b.querySelector('.t').textContent, b.querySelector('.c')?.textContent ?? null, open]; }));
  const fold = (id, root = '.nt-doc') => p.$eval(`${root} [data-section="${id}"] .nt-fold-b`, (b) => b.click()).then(() => sleep(100));
  const groups = (root) => p.$$eval(`${root} .nt-ag-g`, (gs) => gs.map((g) => [g.dataset.owner, [...g.querySelectorAll('.nt-ag-i')].map((i) => [i.querySelector('.tx').textContent, i.querySelector('.nt-ag-due')?.textContent ?? null, i.querySelector('.nt-checkbox') ? i.querySelector('.nt-checkbox').classList.contains('on') : null])]));

  await openNote('Rhapsody rollout review');
  const FOLDS = [['Decisions', '2', false], ['Others’ action items', '3', false], ['Open questions', '1', false], ['Follow-ups for me', '1', true]];
  eq('opens with the summary and my action items', await heads(), ['TL;DR', 'My action items']);
  eq('the rest is one line each, in the file\'s order; follow-ups open', await folds(), FOLDS);
  T.check('nothing of a folded section, nor the speaker mapping, is on the page', await p.$eval('.nt-doc', (e) => !e.innerText.includes('Payments first') && !e.textContent.includes('Speaker mapping')));
  eq('only my own items are read at once', await p.$$eval('.nt-doc .nt-ag-i', (l) => l.filter((e) => e.offsetParent).map((e) => e.closest('.nt-ag-g').dataset.owner)), ['Me', 'Me']);
  await p.focus('.nt-doc [data-section=decisions] .nt-fold-b'); await p.keyboard.press('Enter'); await sleep(100); await fold('actions-others');
  eq('Enter or a click unfolds a line, each on its own', (await folds()).map((f) => f[2]), [true, true, false, true]);
  if (process.env.SHOT_OPEN) await p.screenshot({ path: process.env.SHOT_OPEN });
  await openNote('GoNexus demo prep'); await openNote('Rhapsody rollout review');
  eq('coming back to a note, it is folded again', await folds(), FOLDS);
  await p.evaluate(() => [...document.querySelectorAll('.nt-nav button')].find((b) => b.textContent.startsWith('Decisions')).click()); await sleep(150);
  eq('the Decisions tab unfolds them', (await folds())[0], ['Decisions', '2', true]);
  eq('nested decisions, a table, bold and italics', await p.evaluate(() => { const q = (s) => document.querySelectorAll('.nt-doc ' + s).length; return [q('[data-section=decisions] ul ul li'), q('[data-section=questions] td'), q('[data-section=summary] strong'), q('[data-section=summary] em')]; }), [2, 4, 1, 1]);
  eq('links open outside', await p.$$eval('.nt-doc .nt-md a, .nt-doc .nt-mdi a', (as) => as.map((a) => [a.href, a.target])), [['https://example.com/rollout', '_blank'], ['https://example.com/quota', '_blank']]);
  eq('each block and nested item has a place', await p.$$eval('[data-section=decisions] [data-nb]', (els) => els.map((e) => e.dataset.nb)), ['decisions.0', 'decisions.0.0', 'decisions.0.0.0', 'decisions.0.0.1', 'decisions.0.1']);
  const G = [['Me', [['Write the rollback runbook', '12/23', false], ['Share the rollout plan', 'today', false]]], ['Person 1', [['Book the two onboarding slots', '12/22', null], ['Check the quota page', null, null]]], ['[SPK2]', [['Tell Payments and Ops', null, null]]]];
  eq('by person, Due kept, only my items have a checkbox', await groups('.nt-doc'), G);
  const count = () => p.$$eval('.nt-nav button', (bs) => bs.map((b) => b.querySelector('.n')?.textContent ?? null));
  eq('Actions counts my open items', await count(), [null, '2', '2', '1']);
  if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });

  await p.click('.nt-doc .nt-ag-g.mine .nt-checkbox'); await sleep(120);
  eq('a tick stores the done state only', await overlay(), { actionDone: { 'write the rollback runbook#0': true } });
  eq('…and is no longer counted', (await count())[1], '1');

  // Edit a section.
  await press('Edit', '[data-section=decisions]');
  const area = '[data-section=decisions] textarea';
  T.check('the editor holds the section as written', (await p.$eval(area, (e) => e.value)).startsWith('- **Next teams**: Payments and Ops, in sprint 52\n  - Payments first'));
  await p.focus(area); await p.keyboard.type('draft '); await fold('decisions'); await fold('decisions');
  T.check('folding the line keeps an unsaved edit', (await p.$eval(area, (e) => e.value)).includes('draft '));
  await p.focus(area); await p.keyboard.press('Escape'); await sleep(120);
  T.check('Esc leaves it unchanged, the note stays open', !(await p.$(area)) && !!(await p.$('.nt-title')) && !(await overlay()).decisions);
  await press('Edit', '[data-section=decisions]'); await press('Save', '[data-section=decisions]');
  T.check('saving without a change stores nothing', !(await overlay()).decisions);
  await press('Edit', '[data-section=decisions]');
  await p.$eval(area, (e) => { const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(e, '- **Mine**\n  - nested\n- second'); e.dispatchEvent(new Event('input', { bubbles: true })); });
  await press('Save', '[data-section=decisions]');
  eq('my version is stored one entry a bullet', (await overlay()).decisions, ['**Mine**\n  - nested'.replace('  - ', '- '), 'second']);
  const decText = () => p.$eval('[data-section=decisions] .nt-md', (e) => [e.querySelectorAll('ul ul li').length, e.textContent.includes('Mine')]);
  eq('…and shown, nesting kept', await decText(), [1, true]);
  await press('Show full version', '[data-section=decisions]'); eq('Show full version', await decText(), [2, false]);
  await press('Show your version', '[data-section=decisions]'); eq('…and back', await decText(), [1, true]);
  await press('Edit', '[data-section=decisions]'); await press('Restore original', '[data-section=decisions]');
  eq('Restore original drops my version', [await decText(), (await overlay()).decisions ?? null], [[2, false], null]);

  // An edit that leaves just what the short list has must not come undone.
  await press('Edit', '[data-section=decisions]');
  await p.$eval(area, (e) => { const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(e, 'Roll out to Payments and Ops in sprint 52'); e.dispatchEvent(new Event('input', { bubbles: true })); });
  // Esc / Enter while an input method is composing belong to it.
  const composing = (sel, key) => p.$eval(sel, (e, k) => e.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, isComposing: true })), key).then(() => sleep(80));
  await composing(area, 'Escape'); T.check('Esc of an input method keeps the draft', !!(await p.$(area)));
  await press('Save', '[data-section=decisions]');
  eq('an edit equal to the short list stays', await p.$eval('[data-section=decisions] .nt-md', (e) => e.textContent.trim()), 'Roll out to Payments and Ops in sprint 52');
  await press('Edit', '[data-section=decisions]'); await press('Restore original', '[data-section=decisions]');
  T.check('Restore original leaves nothing of it', !Object.keys(await overlay()).some((k) => k.startsWith('decisions')), await overlay());

  // Edit an action, its owner; add one.
  await fold('actions-others');
  await p.evaluate(() => [...document.querySelectorAll('.nt-doc .nt-ag-i .tx')].find((e) => e.textContent.startsWith('Tell Payments')).click()); await sleep(80);
  await composing('.nt-ag-i textarea', 'Enter'); T.check('Enter of an input method doesn\'t end the edit', !!(await p.$('.nt-ag-i textarea')));
  await p.keyboard.type('Tell *both* teams'); await p.keyboard.press('Enter'); await sleep(120);
  const acts = (await overlay()).actions;
  eq('an edited action keeps its place, the others their Due and ticks', acts.map((a) => [a.text, a.owner, a.due ?? null, a.done]), [['Book the two onboarding slots', 'Person 1', '12/22', false], ['Write the rollback runbook', 'Me', '12/23', true], ['Tell *both* teams', '[SPK2]', null, false], ['Check the [quota page](https://example.com/quota)', 'Person 1', null, false], ['Share the rollout plan', 'Me', 'today', false]]);
  await p.evaluate(() => [...document.querySelectorAll('.nt-doc .nt-ag-g[data-owner="[SPK2]"] .nt-owner')][0].click()); await sleep(80);
  await p.keyboard.type('Me'); await p.keyboard.press('Enter'); await sleep(120);
  eq('giving an item to Me makes it mine', (await groups('.nt-doc')).map(([o, items]) => [o, items.length]), [['Me', 3], ['Person 1', 2]]);
  await press('+ action'); eq('+ action is mine', (await groups('.nt-doc'))[0][1].at(-1), ['New action…', null, false]);

  // The same meeting on the intent page and in the calendar's side panel.
  await p.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle0' });
  await openNote('GoNexus demo prep');
  eq('…folded the same way', await folds(), [['Decisions', '1', false], ['Others’ action items', '1', false]]);
  eq('…and says so when nothing is mine', await p.$eval('.nt-doc [data-section=actions] .nt-none', (e) => e.textContent), 'No action items under your name.');
  eq('a note without its full text shows its lists as before', [await heads(), await p.$$eval('.nt-doc .nt-bullet .tx', (e) => e.map((x) => x.textContent)), await groups('.nt-doc')], [['Summary', 'My action items'], ['Demo flow agreed; the data seeding step is still manual.', 'Demo uses the staging tenant'], [['Person 1', [['Automate data seeding', null, null]]]]]);
  await press('week'); await p.evaluate(() => [...document.querySelectorAll('.main *')].filter((e) => e.children.length === 0 && e.textContent.includes('Rhapsody rollout')).at(-1).click());
  await p.waitForSelector('.b-np .nt-ag'); await sleep(150);
  eq('side panel: the same sections, folds and groups', [await p.$$eval('.b-np .nt-digest h4', (e) => e.map((x) => x.textContent)), await folds('.b-np'), await groups('.b-np')], [['TL;DR', 'My action items'], FOLDS, G]);
  await p.evaluate(() => document.querySelector('.b-pop [aria-label=Close], .popover [aria-label=Close]')?.click()); await sleep(150);
  if (process.env.SHOT_SIDE) await p.screenshot({ path: process.env.SHOT_SIDE });
  await p.$eval('.b-np .nt-ag-g.mine .nt-checkbox', (e) => e.click()); await sleep(120);
  await openNote('Rhapsody rollout review');
  eq('…a tick there shows in the note', (await groups('.nt-doc'))[0][1].map((x) => x[2]), [true, false]);
  eq('no error on the page', errors, []);
} catch (e) { T.check('ran to the end', false, String(e.stack ?? e)); } finally { await browser.close(); await server.close(); fs.rmSync(profile, { recursive: true, force: true }); }
T.done();
