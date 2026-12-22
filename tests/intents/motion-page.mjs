// Shared by history-motion.mjs (and anything that wants to film the canvas):
// the real renderer in headless Chrome on a clock of our own. A machine under
// load — or without a display — gives a page a frame every 30–120 ms, too few
// to say anything about a 300 ms transition; here a frame is always 1000/60 ms.
//
// Replaced once the page is up: performance.now, requestAnimationFrame,
// setTimeout, and the time of CSS transitions. As in Chrome, a frame's
// timestamp lies a little BEFORE what performance.now() says to an input
// event handled in that frame (EARLY).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT } from './store-harness.mjs';

export async function openCanvas({ port, width = 1160, height = 1080 }) {
  const require = createRequire(import.meta.url);
  const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
  const { createServer } = await import('vite');
  process.env.YCAL_HARNESS_DEMO = 'intents';
  process.env.HARNESS_PORT = String(port);
  const server = await createServer({ configFile: path.join(ROOT, 'tools/ui-harness/vite.config.mjs'), logLevel: 'error' });
  await server.listen();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-motion-'));
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, userDataDir: profile,
  });
  const close = async () => { await browser.close(); await server.close(); fs.rmSync(profile, { recursive: true, force: true }); };
  const open = async (w = width, h = height) => {
    const p = await browser.newPage(); await p.setViewport({ width: w, height: h });
    await p.goto(`http://localhost:${port}/?history=busy`, { waitUntil: 'networkidle0' });
    await p.waitForFunction(() => [...document.querySelectorAll('button')].some((e) => e.textContent.trim() === 'intents'));
    await p.evaluate(() => [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'intents').click());
    await p.waitForFunction(() => window.__imap && document.querySelectorAll('.imap .tl .mk').length > 0);
    await new Promise((r) => setTimeout(r, 700));
    await p.evaluate(installClock);
    return p;
  };
  try { return { page: await open(), open, close }; } catch (e) { await close(); throw e; }
}

/** Runs in the page. */
function installClock() {
  const FRAME = 1000 / 60, EARLY = 2, VIS = 0.04;      // VIS: the planner's own SEEN
  let t = performance.now(), id = 1e6;
  let rafs = new Map(); const timers = new Map();
  performance.now = () => t + EARLY;
  window.requestAnimationFrame = (f) => { rafs.set(++id, f); return id; };
  window.cancelAnimationFrame = (k) => { rafs.delete(k); };
  const realClear = window.clearTimeout.bind(window);
  window.setTimeout = (f, ms = 0, ...a) => { timers.set(++id, { at: t + EARLY + ms, f: () => f(...a) }); return id; };
  window.clearTimeout = (k) => { if (!timers.delete(k)) realClear(k); };
  const css = new WeakMap();
  const frame = () => {
    t += FRAME;
    for (const [k, x] of [...timers]) if (x.at <= t) { timers.delete(k); x.f(); }
    const due = rafs; rafs = new Map();
    for (const f of due.values()) f(t);
    for (const a of document.getAnimations()) {
      const at = css.has(a) ? css.get(a) + FRAME : 0; css.set(a, at);
      a.pause();
      if (at >= a.effect.getComputedTiming().endTime) a.finish(); else a.currentTime = at;
    }
  };

  const shot = () => {
    const ns = [...document.querySelectorAll('.imap .world .nd')].map((e) => {
      const r = e.getBoundingClientRect();
      return { id: e.dataset.id, o: Number(getComputedStyle(e).opacity), x: r.left, y: r.top, r: r.right, b: r.bottom };
    }).filter((n) => n.o > VIS);
    const pairs = [];
    for (let i = 0; i < ns.length; i++) for (let j = i + 1; j < ns.length; j++) {
      const a = ns[i], b = ns[j];
      const w = Math.min(a.r, b.r) - Math.max(a.x, b.x), h = Math.min(a.b, b.b) - Math.max(a.y, b.y);
      if (w > 1 && h > 1) pairs.push(`${a.id}×${b.id}`);
    }
    const target = window.__imap.target?.(), want = target ? Object.keys(target) : null;
    // Lines through a node that is neither end, from the path data (M x y H x C …). Only
    // through one that is in its place: a node on its way passes in front of lines, and one
    // caught half-way by the next change may wait in a gap with a line behind it.
    const placed = (n) => !target || !target[n.id] || Math.hypot(n.x - target[n.id][0], (n.y + n.b) / 2 - target[n.id][1]) < 1.5;
    const lines = [], m = document.querySelector('.imap .edges').getScreenCTM();
    for (const p of document.querySelectorAll('.imap .edges > path:not([marker-end])')) {
      if (Number(p.getAttribute('stroke-opacity') ?? 1) < 0.15) continue;
      const v = (p.getAttribute('d').match(/-?[\d.]+(?:e[-+]?\d+)?/g) || []).map(Number); if (v.length !== 9) continue;
      const [x1, y1, xc, ax, ay, bx, by, x2, y2] = v, pts = [];
      for (let k = 0; k < 8; k++) pts.push([x1 + (xc - x1) * k / 8, y1]);
      for (let k = 0; k <= 24; k++) { const u = k / 24, w = 1 - u; pts.push([w * w * w * xc + 3 * w * w * u * ax + 3 * w * u * u * bx + u * u * u * x2, w * w * w * y1 + 3 * w * w * u * ay + 3 * w * u * u * by + u * u * u * y2]); }
      for (const q of pts) { q[0] = q[0] * m.a + m.e; q[1] = q[1] * m.d + m.f; }
      const at = (n, q, g) => q[0] > n.x - g && q[0] < n.r + g && q[1] > n.y - g && q[1] < n.b + g;
      for (const n of ns) if (placed(n) && !at(n, pts[0], 4) && !at(n, pts[pts.length - 1], 4) && pts.some((q) => at(n, q, -3))) lines.push(n.id);
    }
    const ids = ns.map((n) => n.id);
    // how much of the tree of this moment is there to be seen (null: a build without the hook)
    const clear = new Set(ns.filter((n) => n.o >= 0.5).map((n) => n.id));
    // the playhead's line (its label is centred on it), measured, not asked for
    const ph = document.querySelector('.imap .tl .ph rect')?.getBoundingClientRect(), info = window.__imap.viewInfo();
    const head = ph && { x: ph.left + ph.width / 2, idx: info ? info.idx : null, seq: info ? info.seq : null, boxed: document.querySelectorAll('.imap .tl .mk > rect[stroke-width="1.4"]').length };
    return { head, pairs, lines, shown: want && want.filter((k) => clear.has(k)).length / want.length, dup: ids.length - new Set(ids).size, at: Object.fromEntries(ns.map((n) => [n.id, [n.x, (n.y + n.b) / 2, n.o]])) };
  };
  const mouse = (type, x, y) => {
    const on = type === 'mousedown' ? document.elementFromPoint(x, y) : window;
    on.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
  };
  window.__clock = {
    frame, shot, mouse,
    /** script: one entry per frame, a list of mouse events ([type, x, y]) or null. Answers a shot per frame. */
    play(script) {
      const out = [{ t: 0, ...shot() }];
      script.forEach((evs, k) => { for (const e of evs ?? []) { if (e === 'now') [...document.querySelectorAll('.imap .sh button')].find((b) => /Back to now/.test(b.textContent))?.click(); else mouse(...e); } frame(); out.push({ t: (k + 1) * FRAME, ...shot() }); });
      return out;
    },
  };
}

/** Scripts: arrays of per-frame mouse events. */
export const still = (n) => Array.from({ length: n }, () => null);
export const click = (x, y) => [[['mousedown', x, y], ['mouseup', x, y]]];
export function drag(y, xs) {
  return [[['mousedown', xs[0], y]], ...xs.slice(1).map((x) => [['mousemove', x, y]]), [['mouseup', xs[xs.length - 1], y]]];
}
export const line = (a, b, perFrame) => { const n = Math.max(1, Math.round(Math.abs(b - a) / perFrame)); return Array.from({ length: n + 1 }, (_, k) => a + (b - a) * k / n); };
