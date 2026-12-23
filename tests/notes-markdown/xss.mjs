// Hostile note text through the real NoteMarkdown / NoteInline in Chrome:
// nothing runs, nothing is fetched, only plain formatting and http(s) /
// mailto / tel links that open outside get into the page. A note is written
// by a model from what people said, so its text is untrusted.
//
//   part of: npm run test:notes-markdown-ui (needs Chrome and puppeteer-core, see ui.mjs)
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import { ROOT, checker } from '../intents/store-harness.mjs';

const T = checker();
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const built = await esbuild.build({
  stdin: {
    contents: `import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { NoteInline, NoteMarkdown } from './src/renderer/src/components/NoteMarkdown';
      window.show = (text, inline) => {
        const host = document.createElement('div'); document.body.replaceChildren(host);
        flushSync(() => createRoot(host).render(inline ? <NoteInline text={text} /> : <NoteMarkdown text={text} id="t" />));
      };`,
    resolveDir: ROOT, loader: 'tsx',
  },
  bundle: true, format: 'iife', write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
});

const run = 'window.pwned=1';
const PAYLOADS = [
  `<script>${run}</script>`,
  `<img src=x onerror="${run}">`,
  '![x](https://evil.example/track.png)',
  `![x](javascript:${run})`,
  `[click](javascript:${run})`,
  `[click](JaVaScRiPt:${run})`,
  `[click](java\tscript:${run})`,
  `[click](&#106;avascript:${run})`,
  `[click](data:text/html,<script>${run}</script>)`,
  '[click](file:///etc/passwd)',
  '[click](vbscript:x)',
  '[click](ycal-media://x)',
  '[click](//evil.example/x)',
  '[click](/relative)',
  `[click](https://ok.example "t\\" onmouseover=\\"${run}")`,
  `<a href="javascript:${run}" onclick="${run}">a</a>`,
  `<svg onload="${run}"><script>${run}</script></svg>`,
  `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=${run}&gt;">`,
  '<iframe src="https://evil.example"></iframe>',
  '<style>@import url(https://evil.example/x.css);</style>',
  '<link rel=stylesheet href=https://evil.example/x.css>',
  '<form action="https://evil.example"><input name=a><button>go</button></form>',
  `<details open ontoggle="${run}">x</details>`,
  '<p style="background:url(https://evil.example/x)">x</p>',
  '<base href="https://evil.example/">',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  `\`<img src=x onerror=${run}>\``,
  `| a | b |\n|---|---|\n| <img src=x onerror=${run}> | [x](javascript:1) |`,
  '<https://ok.example/a>',
  `<javascript:${run}>`,
  'https://ok.example/auto and www.ok.example and me@ok.example',
  `[ref]\n\n[ref]: javascript:${run}`,
  `**bold（說明）**內文 **<img src=x onerror=${run}>**`,
  '<div data-nb="actions.r-0" class="nt-ag" id="root">x</div>',
  `- [ ] task <input type=checkbox onclick=${run}>`,
  '<a href="https://ok.example" target="_self" rel="opener">x</a>',
  `<noscript><p title="</noscript><img src=x onerror=${run}>">`,
  `<textarea><img src=x onerror=${run}></textarea>`,
  `&lt;script&gt;${run}&lt;/script&gt;`,
  '<video src=https://evil.example/v.mp4 autoplay></video><audio src=https://evil.example/a.mp3 autoplay>',
  '<object data="https://evil.example"></object><embed src="https://evil.example">',
];

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-notes-xss-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, userDataDir: profile,
});
try {
  const p = await browser.newPage();
  const asked = [];
  await p.setRequestInterception(true);
  p.on('request', (r) => { if (r.url() === 'about:blank') { void r.continue(); return; } asked.push(r.url()); void r.abort(); });
  p.on('dialog', (d) => { asked.push(`dialog ${d.message()}`); void d.dismiss(); });
  await p.setContent('<!doctype html><body></body>');
  await p.addScriptTag({ content: built.outputFiles[0].text });
  // What is wrong with what is on the page now; [] = nothing.
  const wrong = () => p.evaluate(() => {
    const tags = new Set('A P BR STRONG EM DEL CODE PRE UL OL LI BLOCKQUOTE HR H1 H2 H3 H4 H5 H6 TABLE THEAD TBODY TR TH TD DIV SPAN'.split(' '));
    const attrs = new Set(['href', 'target', 'rel', 'class', 'data-nb', 'start', 'align']);
    const out = window.pwned ? ['script ran'] : [];
    for (const e of document.body.querySelectorAll('*')) {
      if (!tags.has(e.tagName)) out.push(`<${e.tagName}>`);
      for (const a of e.attributes) if (!attrs.has(a.name)) out.push(`${e.tagName}[${a.name}]`);
      if (e.tagName !== 'A') continue;
      const href = e.getAttribute('href');
      if (href !== null && !/^(https?|mailto|tel):/i.test(href)) out.push(`href ${href}`);
      if (e.target !== '_blank' || !/noopener/.test(e.rel)) out.push('link opens inside');
    }
    return out;
  });
  for (const inline of [false, true]) {
    const bad = [];
    for (const t of PAYLOADS) {
      await p.evaluate((x, i) => window.show(x, i), t, inline);
      const w = await wrong();
      if (w.length) bad.push([t, w]);
    }
    T.check(`${PAYLOADS.length} hostile texts, ${inline ? 'inline' : 'as a block'}: only plain formatting and outside links`, bad.length === 0, bad);
  }
  await new Promise((r) => setTimeout(r, 400));   // a late handler or request
  T.check('nothing ran, nothing was fetched', asked.length === 0 && !(await p.evaluate(() => window.pwned)), asked);
  // The check itself: unsanitized HTML must be caught.
  await p.evaluate(() => { document.body.innerHTML = '<img alt="x" onclick="1"><a href="javascript:1">x</a>'; });
  T.check('…and the check sees what a missing sanitizer would let in', (await wrong()).length >= 4, await wrong());
  await p.evaluate(() => window.show('[a](https://ok.example/a) **b** `c`', false));
  T.check('a normal link is still there', await p.evaluate(() => document.querySelector('a')?.href === 'https://ok.example/a' && !!document.querySelector('strong') && !!document.querySelector('code')));
} catch (e) { T.check('ran to the end', false, String(e.stack ?? e)); } finally { await browser.close(); fs.rmSync(profile, { recursive: true, force: true }); }
T.done();
