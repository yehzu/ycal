// What the Intents canvas looks like BETWEEN two history points, in the real
// renderer (browser harness, `?history=busy`: 19 active intents, three
// levels, up to 9 changes per entry). A still of either end is always fine;
// the way of being wrong is in the frames between: nodes stacked on one
// another, lines through other nodes, the whole tree jumping, a node that
// vanishes here and appears there, leftovers after a fast scrub.
//
// Every frame (60 a second, on the test's own clock — motion-page.mjs) is
// measured from the DOM: boxes and computed opacity, never the engine's own
// idea of where things are. Every third one is the 50 ms sample.
//
// Needs Chrome and puppeteer-core like panel-ui.mjs:
//   npm i --no-save puppeteer-core   (or PUPPETEER_MODULE=/abs/path/to/puppeteer-core)
//   npm run test:intents-motion
//   MOTION_REPORT=/abs/file.json   also write the numbers there
//   MOTION_ONLY_REPORT=1           never fail (to measure an older build)
import * as fs from 'node:fs';
import { checker } from './store-harness.mjs';
import { click, drag, line, openCanvas, still } from './motion-page.mjs';

const T = checker();
const report = { steps: [], scrubs: [], now: null, small: null };
const FULL = 0.95;

function summarize(frames, name) {
  const s50 = frames.filter((_, k) => k % 3 === 0), root = frames.map((f) => f.at.__root).filter(Boolean);
  const max = (a) => a.reduce((m, x) => Math.max(m, x), 0);
  let jump = 0, who = '', crossedFrames = 0; const swaps = [], crossed = new Set();
  frames.forEach((f, k) => {
    const g = frames[k - 1]; if (!g) return;
    for (const [id, p] of Object.entries(f.at)) {
      const q = g.at[id]; if (!q) continue;
      const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
      if (p[2] > 0.3 && q[2] > 0.3 && d > jump) { jump = d; who = id; }
    }
    const hit = f.lines.filter((id) => f.at[id] && g.at[id] && Math.hypot(f.at[id][0] - g.at[id][0], f.at[id][1] - g.at[id][1]) < 0.5);
    if (hit.length) crossedFrames++;
    for (const id of hit) crossed.add(id);
  });
  // there at both ends, but gone or faint in between: not a move but a swap
  const a = frames[0].at, z = frames[frames.length - 1].at;
  for (const id of Object.keys(z)) if (a[id]?.[2] > FULL && frames.some((f) => !f.at[id] || f.at[id][2] < 0.5)) swaps.push(id);
  let settle = 0;
  for (const f of frames) if (Object.keys({ ...f.at, ...z }).some((id) => !f.at[id] || !z[id] || Math.hypot(f.at[id][0] - z[id][0], f.at[id][1] - z[id][1]) > 1 || Math.abs(f.at[id][2] - z[id][2]) > 0.05)) settle = f.t;
  return {
    name, frames: frames.length, shown: Math.round(frames.reduce((n, f) => n + (f.shown ?? 0), 0) / frames.length * 100) / 100, samples50: s50.length,
    overlapMax50: max(s50.map((f) => f.pairs.length)), overlapSamples50: s50.filter((f) => f.pairs.length).length,
    overlapMaxAll: max(frames.map((f) => f.pairs.length)), overlapFramesAll: frames.filter((f) => f.pairs.length).length,
    crossed: [...crossed], crossedFrames, linesMax: max(frames.map((f) => f.lines.length)), dupMax: max(frames.map((f) => f.dup)), swaps,
    rootMove: Math.round(max(root.map((p) => Math.hypot(p[0] - root[0][0], p[1] - root[0][1])))),
    maxStepPx: Math.round(jump), maxStepId: who, settleMs: Math.round(settle),
    pairs: [...new Set(frames.flatMap((f) => f.pairs))].slice(0, 12),
  };
}

const { page: p, open, close } = await openCanvas({ port: Number(process.env.HARNESS_PORT || 5298) });
try {
  const shape = await p.evaluate(() => { const v = Object.values(window.__imap.live()); return { active: v.filter((x) => !x.archived).length, archived: v.filter((x) => x.archived).length, entries: window.__imap.ops() }; });
  T.check('the data has the shape of the report: 19 active, 2 archived, 15 entries', shape.active === 19 && shape.archived === 2 && shape.entries === 15, shape);
  const covered = (page) => page.evaluate(() => {
    const cv = document.querySelector('.imap .cv').getBoundingClientRect(), lg = document.querySelector('.imap .legend').getBoundingClientRect();
    return [...document.querySelectorAll('.imap .world .nd:not(.gone)')].filter((e) => {
      const r = e.getBoundingClientRect();
      return (r.left < lg.right && r.right > lg.left && r.top < lg.bottom && r.bottom > lg.top) || r.bottom > cv.bottom || r.top < cv.top || r.left < cv.left || r.right > cv.right;
    }).map((e) => e.dataset.id);
  });
  const play = async (name, script) => summarize(await p.evaluate((s) => window.__clock.play(s), script), name);
  const ms = await p.evaluate(() => window.__imap.markers()), tl = await p.evaluate(() => window.__imap.timeline());

  // 1. one step at a time: every entry backwards, then forwards, then Now
  const order = [...ms].reverse().concat(ms.slice(1));
  for (const [k, m] of order.entries()) report.steps.push(await play(`${k < ms.length ? '←' : '→'} entry ${m.seq}`, [...click(m.x, m.y), ...still(48)]));
  report.steps.push(await play('→ Now', [['now'], ...still(48)]));
  report.now = { covered: await covered(p) };

  // 2. dragging the playhead, a mouse move on every frame, waiting for nothing
  const y = tl.trackY + 24, a = ms[0].x, z = ms[ms.length - 1].x, now = tl.nowX - 8;
  let seed = 11; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const rests = [];
  const jumps = Array.from({ length: 60 }, () => { const m = ms[Math.floor(rnd() * ms.length)]; return Array.from({ length: 1 + Math.floor(rnd() * 14) }, () => m.x + rnd() * 4 - 2); }).flat();
  for (const [name, xs] of [
    ['slow drag there and back (4 px a frame)', [...line(now, a, 4), ...line(a, z, 4)]],
    ['fast drag back and forth (45 px a frame)', [...line(now, a, 45), ...line(a, z, 45), ...line(z, a, 45), ...line(a, z - 40, 45)]],
    ['wiggle on one entry', Array.from({ length: 90 }, (_, k) => ms[6].x + 3 * Math.sin(k / 3))],
    ['60 random jumps, 1–14 frames apart', jumps],
  ]) {
    const r = await play(name, [...drag(y, xs), ...still(60)]);
    r.rest = await p.evaluate(() => {
      const s = window.__clock.shot(), want = window.__imap.target ? window.__imap.target() : null, dom = document.querySelectorAll('.imap .world .nd').length;
      const off = want && Object.entries(want).filter(([id, q]) => !s.at[id] || Math.hypot(s.at[id][0] - q[0], s.at[id][1] - q[1]) > 1 || s.at[id][2] < 0.99).map(([id]) => id);
      return { dom, target: want && Object.keys(want).length, off, pairs: s.pairs.length };
    });
    report.scrubs.push(r); rests.push(r.rest);
  }

  // …and the playhead itself, on a day with more entries than there is room for: their markers are
  // spread to the left of their true time, and between two of them the line once sprang back to it.
  const heads = async (xs, y0 = y) => {
    const f = await p.evaluate((s) => window.__clock.play(s), [...drag(y0, xs), ...still(20)]);
    return { held: f.slice(1, xs.length + 1).map((x, k) => ({ ...x.head, mouse: xs[k] })), rest: f[f.length - 1].head, let_go: f.slice(xs.length + 1).map((x) => x.head.x) };
  };
  const away = (h, by = 0) => Math.max(...h.held.map((q) => Math.abs(q.x - (q.mouse - by))));
  const sorted = (v) => v.every((n, k) => !k || n >= v[k - 1]);
  const right = await heads(line(a, z, 1.5)), left = await heads(line(z, a, 1.5));
  const old = ms.filter((m, k) => k && m.x - ms[k - 1].x < 21.5);
  const between = await heads([ms[4].x, ms[4].x + 6, ms[4].x + 9]);
  const fromDot = await heads(line(ms[5].x + 5, ms[9].x + 5, 3), ms[5].y);
  await p.evaluate((s) => window.__clock.play(s), [...click(ms[6].x, ms[6].y), ...still(30)]);
  const fromLabel = await heads([ms[6].x + 20, ms[6].x + 20, ms[6].x + 22], tl.trackY + 40);
  report.playhead = {
    crowded: old.length, away: [right, left].map((h) => Math.round(away(h) * 10) / 10), ordered: [sorted(right.held.map((q) => q.idx)), sorted(left.held.map((q) => -q.idx))],
    unboxed: [right, left].map((h) => h.held.filter((q) => q.mouse >= old[0].x && q.mouse <= old[old.length - 1].x && q.boxed !== 1).length),
    between: { rest: between.rest, want: ms[4].x, step: Math.max(...between.let_go.slice(1).map((x, k) => Math.abs(x - between.let_go[k]))) },
    fromDot: { away: away(fromDot, 5), seq: fromDot.rest.seq, want: ms[9].seq }, fromLabel: { away: away(fromLabel, 20), seq: fromLabel.rest.seq, want: ms[6].seq },
  };

  // 3. a small window: Now is scaled until it fits
  const q = await open(1000, 760);
  report.small = { covered: await covered(q) };
  // …and gets there from a past tree fitted at 100 %: the viewport travels, and stops under a mouse button instead of jumping
  const qms = await q.evaluate(() => window.__imap.markers());
  const toNow = async (press) => {
    await q.evaluate(([x, y]) => { window.__clock.play([[['mousedown', x, y], ['mouseup', x, y]], ...Array(48).fill(null)]); document.querySelector('.imap [data-z="fit"]').click(); }, [qms[0].x, qms[0].y]);
    const box = await q.evaluate(() => { const r = document.querySelector('.imap .cv').getBoundingClientRect(); return [r.right - 30, r.top + 20]; });
    const f = await q.evaluate((s) => window.__clock.play(s), [['now'], ...still(5), press ? [['mousedown', ...box], ['mouseup', ...box]] : null, ...still(48)]);
    const y = f.map((x) => x.at.__root[1]), x = f.map((k) => k.at.__root[0]);
    return { moved: Math.round(Math.abs(y[y.length - 1] - y[0]) + Math.abs(x[x.length - 1] - x[0])), step: Math.max(...y.slice(1).map((v, k) => Math.abs(v - y[k]))), after: Math.abs(y[y.length - 1] - y[7]), covered: await covered(q) };
  };
  report.camera = { free: await toNow(false), pressed: await toNow(true) };

  const all = [...report.steps, ...report.scrubs], bad = (f) => all.filter(f).map((r) => ({ name: r.name, n: r.overlapMaxAll, pairs: r.pairs.slice(0, 4), crossed: r.crossed, root: r.rootMove, step: [r.maxStepPx, r.maxStepId], swaps: r.swaps, settle: r.settleMs }));
  T.check('no two nodes overlap in any 50 ms sample', !bad((r) => r.overlapMax50).length, bad((r) => r.overlapMax50));
  T.check('…nor in any frame', !bad((r) => r.overlapMaxAll).length, bad((r) => r.overlapMaxAll));
  T.check('no line runs through a node that is in its place', !bad((r) => r.crossed.length).length, bad((r) => r.crossed.length));
  T.check('the root stays where it is', !bad((r) => r.rootMove > 1).length, bad((r) => r.rootMove > 1));
  T.check('no node is on screen twice', !bad((r) => r.dupMax).length, bad((r) => r.dupMax));
  T.check('stepping: a node that is there before and after is never gone in between', !report.steps.some((r) => r.swaps.length), report.steps.filter((r) => r.swaps.length).map((r) => [r.name, r.swaps]));
  T.check('…and moves, never jumps (≤ 80 px a frame)', report.steps.every((r) => r.maxStepPx <= 80), bad((r) => r.maxStepPx > 80));
  T.check('dragging: ≤ 160 px a frame (it runs up to 3× as fast to keep up)', report.scrubs.every((r) => r.maxStepPx <= 160), bad((r) => r.maxStepPx > 160));
  T.check('…and keeps up: on average ≥ 80 % of the tree of the moment is on screen', report.scrubs.every((r) => r.shown >= 0.8), report.scrubs.map((r) => [r.name, r.shown]));
  T.check('every step is over within 700 ms', report.steps.every((r) => r.settleMs <= 700), bad((r) => r.settleMs > 700));
  T.check('after a drag: exactly the target tree at its places, nothing left over', rests.every((r) => r.off && !r.off.length && r.dom === r.target && !r.pairs), rests);
  T.check('Now: no node under the Gestures box or the History area', !report.now.covered.length, report.now.covered);
  const ph = report.playhead;
  T.check('the playhead: there are markers packed side by side to drag it over', ph.crowded >= 8, ph.crowded);
  T.check('…it stays under the mouse all the way, both ways (≤ 1 px off)', ph.away.every((v) => v <= 1), ph.away);
  T.check('…the history goes one way when the mouse does', ph.ordered.every(Boolean), ph.ordered);
  T.check('…and over packed markers one of them is always the chosen one', !ph.unboxed.some(Boolean), ph.unboxed);
  T.check('let go beside a marker: it glides onto it', Math.abs(ph.between.rest.x - ph.between.want) < 0.5 && ph.between.step < 6, ph.between);
  T.check('a drag can start on a marker, and does not shift the line to the mouse', ph.fromDot.away <= 1 && ph.fromDot.seq === ph.fromDot.want, ph.fromDot);
  T.check('pressing the edge of its label changes nothing', ph.fromLabel.away <= 1 && ph.fromLabel.seq === ph.fromLabel.want, ph.fromLabel);
  const cam = report.camera;
  T.check('back to a Now that does not fit: the viewport travels there, a little each frame', cam.free.moved > 5 && cam.free.step < cam.free.moved / 3 && !cam.free.covered.length, cam);
  T.check('…and stands still from the moment the mouse is pressed on the canvas', cam.pressed.after < 0.5 && cam.pressed.step < cam.free.moved / 3, cam);
  T.check('Now in a small window: the same', !report.small.covered.length, report.small.covered);
} finally {
  await close();
  if (process.env.MOTION_REPORT) fs.writeFileSync(process.env.MOTION_REPORT, JSON.stringify(report, null, 1));
}
if (process.env.MOTION_ONLY_REPORT) process.exit(0);
T.done();
