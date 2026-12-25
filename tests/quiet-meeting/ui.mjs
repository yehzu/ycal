// A recording set aside as silent, on the screen: the REAL renderer in the
// browser harness (fictional data) under headless Chrome. Its way of being
// wrong is what it was before: a row like any other, and nobody told.
// Needs Chrome and puppeteer-core, like test:notes-markdown-ui:
//   npm run test:quiet-meeting-ui        SHOT=/abs/prefix also takes pictures
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, checker } from '../intents/store-harness.mjs';

const T = checker();
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const { createServer } = await import('vite');
process.env.YCAL_HARNESS_DEMO = 'intents';
const port = 5297;
process.env.HARNESS_PORT = String(port);
const server = await createServer({ configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'error' });
await server.listen();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-quiet-ui-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, userDataDir: profile,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LABEL = 'No sound · not transcribed';
const noSound = { at: 1, ranSec: 4260, heardSec: 3 };
const AUDIO = '/recordings/silent.m4a';
try {
  const p = await browser.newPage(); await p.setViewport({ width: 1500, height: 1000 });
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  // The demo's newest note becomes the silent one; the next has a marker AND a transcript.
  let silent, other;
  await p.setRequestInterception(true);
  p.on('request', async (r) => {
    if (!r.url().includes('/__harness/data.json')) { r.continue(); return; }
    const data = await (await fetch(r.url())).json();
    const [a, b] = [...data.notes].sort((x, y) => y.startedAt - x.startedAt).filter((n) => data.events.some((e) => e.id === n.eventId));
    [silent, other] = [a, b];
    const none = { hasAudio: true, hasTranscript: false, hasSummary: false, noSound };
    Object.assign(a, none, { speakerInitials: [], pendingTermCount: 0 }); Object.assign(b, { noSound });
    delete data.noteBodies[a.eventId].markdown;
    Object.assign(data.noteBodies[a.eventId], none, { audioFile: AUDIO, summary: [], decisions: [], actions: [], openQuestions: [], followups: [], speakers: [], segments: [], terms: [] });
    Object.assign(data.noteBodies[b.eventId], { noSound });
    r.respond({ contentType: 'application/json', body: JSON.stringify(data) });
  });
  await p.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle0' });
  await p.evaluate((id, audioFile, mark) => {
    window.__asked = [];
    window.ycal.recorderReprocess = async (x) => { window.__asked.push(x); return { ok: true }; };
    window.ycal.recorderListRecent = async () => [{ audioFile, baseName: 'silent', eventId: id, hasTranscript: false, hasSummary: false, summaryFile: null, transcriptFile: null, modifiedAt: 1, sizeBytes: 1, noSound: mark }];
  }, silent.eventId, AUDIO, noSound);
  const press = (text, root = 'body') => p.evaluate((t, w) => { const b = [...document.querySelectorAll(`${w} button`)].find((e) => e.textContent.trim().toLowerCase() === t.toLowerCase()); if (!b) throw new Error('no button ' + t); b.click(); }, text, root).then(() => sleep(200));
  const open = async (title) => {
    await p.evaluate((t) => [...document.querySelectorAll('.f-row .f-ttl')].find((e) => e.textContent === t).click(), title);
    await p.waitForFunction((t) => document.querySelector('.nt-title')?.textContent === t, {}, title); await sleep(200);
  };
  const asked = () => p.evaluate(() => window.__asked.splice(0));

  await press('Notes');
  const cards = await p.$$eval('.f-row', (cs) => cs.map((c) => [c.querySelector('.f-ttl').textContent, c.querySelector('.nt-silent-badge')?.textContent ?? null]));
  // Word for word what 0.8.90 said; only a recording set aside for its transcript says more.
  const badge = () => p.$eval('.nt-silent-badge', (e) => e.title);
  T.check('its badge says why', await badge() === 'Nobody was heard in this 71 min recording, so it was not transcribed or uploaded. Open the note to have it transcribed anyway.', await badge());
  T.check('in the list its row says so, and no other row does', JSON.stringify(cards.filter((c) => c[1])) === JSON.stringify([[silent.title, 'no sound']]), cards);
  await open(silent.title);
  const doc = await p.$eval('.nt-doc', (e) => e.innerText);
  T.check('opened: what happened, how long it ran, and nothing claiming it was transcribed',
    /Judged silent, so it was not transcribed or uploaded/.test(doc) && /71 min/.test(doc) && !/Auto-transcribed|· whisper/.test(doc), doc.slice(0, 600));
  if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}-notes.png` });
  await press('Transcribe anyway', '.nt-doc');
  let a = await asked();
  T.check('Transcribe anyway runs the whole pipeline on that file, once', a.length === 1 && a[0].eventId === silent.eventId && a[0].audioFile === AUDIO, a);
  await open(other.title);
  T.check('a marker beside a transcript (another Mac has it) says nothing', await p.$('.nt-silent') === null);

  await press('Week');
  const place = () => p.evaluate((t) => { const e = [...document.querySelectorAll('[class*=ev]')].filter((x) => x.textContent.includes(t) && x.getClientRects().length).pop(); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + Math.min(8, r.height / 2)]; }, silent.title);
  const at = await place();
  if (!at) throw new Error('event not on the week grid');
  await p.mouse.click(...at); await sleep(600);
  const row = await p.evaluate(() => [...document.querySelectorAll('.pp-row')].map((e) => e.innerText).find((t) => /transcribed|Recorded/.test(t)) ?? null);
  T.check('in the event popover too, not "Recorded"', !!row && row.includes(LABEL) && !row.includes('Recorded'), row);
  const why = () => p.evaluate((l) => [...document.querySelectorAll('.pp-row span[title]')].find((e) => e.textContent.includes(l))?.title, LABEL);
  T.check('…and why, word for word as in 0.8.90', await why() === 'Nobody was heard in this recording, so it was not transcribed or uploaded. The audio is on this Mac.', await why());
  if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}-popover.png` });
  await press('Transcribe anyway', '.pp-row');
  a = await asked();
  T.check('and it can be transcribed from there', a.length === 1 && a[0].audioFile === AUDIO, a);
  // The same recording, had it been set aside for its transcript.
  Object.assign(noSound, { heardSec: 40, repeated: { times: 28, lines: 42 } });
  await p.reload({ waitUntil: 'networkidle0' });
  await p.evaluate((id, audioFile, mark) => { window.ycal.recorderListRecent = async () => [{ audioFile, baseName: 'silent', eventId: id, hasTranscript: false, hasSummary: false, summaryFile: null, transcriptFile: null, modifiedAt: 1, sizeBytes: 1, noSound: mark }]; }, silent.eventId, AUDIO, noSound);
  await press('Notes');
  T.check('set aside for its transcript: the badge says that instead', /same line over and over \(28 of 42\)/.test(await badge()) && !/Nobody was heard/.test(await badge()), await badge());
  await press('Week'); await p.mouse.click(...await place()); await sleep(600);
  T.check('…and so does the popover', /same line over and over \(28 of 42\)/.test(await why() ?? ''), await why());
  T.check('no errors on the page', errors.length === 0, errors);
} catch (e) { T.check('ran to the end', false, String(e.stack ?? e)); } finally {
  await browser.close(); await server.close(); fs.rmSync(profile, { recursive: true, force: true });
}
T.done();
