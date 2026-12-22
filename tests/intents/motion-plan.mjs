// The canvas's transition planner (intentsMotion.ts) on random trees, pure:
// whatever the two trees are, and wherever a plan is cut off by the next one,
// no two visible nodes are ever on top of one another, everybody ends at its
// place, and a node that stays is never in two places. What it looks like in
// the real renderer is history-motion.mjs.
//
//   part of: npm run test:intents
import { checker, loadShared } from './store-harness.mjs';

const M = await loadShared('src/renderer/src/components/intentsMotion.ts');
const T = checker();
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (a) => a[Math.floor(rnd() * a.length)];

/** The canvas's own layout rules (doLayout), on {id: {parent, order, w}}. */
function layout(tree) {
  const kids = new Map(); for (const [id, n] of Object.entries(tree)) { if (id !== 'root') { if (!kids.has(n.parent)) kids.set(n.parent, []); kids.get(n.parent).push(id); } }
  for (const a of kids.values()) a.sort((p, q) => tree[p].order - tree[q].order || (p < q ? -1 : 1));
  const colW = []; (function walk(id, d) { colW[d] = Math.max(colW[d] ?? 0, tree[id].w); for (const k of kids.get(id) ?? []) walk(k, d + 1); })('root', 0);
  const colX = [0]; for (let d = 1; d <= colW.length; d++) colX[d] = colX[d - 1] + colW[d - 1] + 96;
  const pos = {}; let cur = 0;
  (function place(id, d) {
    const ks = kids.get(id) ?? []; let y;
    if (!ks.length) { y = cur + 22; cur += 44; } else { ks.forEach((k, i) => { if (d === 0 && i) cur += 16; place(k, d + 1); }); y = (pos[ks[0]].y + pos[ks[ks.length - 1]].y) / 2; }
    pos[id] = { x: colX[d], y, w: tree[id].w, h: d === 1 ? 34 : 30 };
  })('root', 0);
  const y0 = pos.root.y; for (const p of Object.values(pos)) p.y -= y0;
  return { pos, gutters: colW.map((w, d) => ({ x0: colX[d] + w, x1: colX[d + 1] })) };
}
const under = (tree, id, anc) => { for (let c = id; c; c = tree[c]?.parent) if (c === anc) return true; return false; };
function mutate(tree, n) {
  const t = structuredClone(tree);
  for (let k = 0; k < n; k++) {
    const ids = Object.keys(t).filter((i) => i !== 'root'), r = rnd();
    if (r < 0.35 || ids.length < 5) t['n' + Math.floor(rnd() * 1e9)] = { parent: rnd() < 0.3 ? 'root' : pick(ids.length ? ids : ['root']), order: rnd() * 10, w: 70 + Math.floor(rnd() * 120) };
    else if (r < 0.5) { const id = pick(ids); for (const c of ids) if (t[c].parent === id) t[c].parent = t[id].parent; delete t[id]; }
    else if (r < 0.75) { const id = pick(ids), p = pick(['root', ...ids]); if (!under(t, p, id)) { t[id].parent = p; t[id].order = rnd() * 10; } }
    else if (r < 0.9) t[pick(ids)].order = rnd() * 10;
    else t[pick(ids)].w = 70 + Math.floor(rnd() * 120);
  }
  return t;
}
const overlaps = (poses) => {
  const v = [...poses].filter(([, p]) => p.o > M.SEEN), out = [];
  for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) {
    const a = v[i][1], b = v[j][1];
    if (Math.min(a.x + a.w * a.s, b.x + b.w * b.s) - Math.max(a.x, b.x) > 0.5 && Math.min(a.y + a.h * a.s / 2, b.y + b.h * b.s / 2) - Math.max(a.y - a.h * a.s / 2, b.y - b.h * b.s / 2) > 0.5) out.push(`${v[i][0]}×${v[j][0]}`);
  }
  return out;
};
const actors = (cur, pos) => [...new Set([...cur.keys(), ...Object.keys(pos)])].map((id) => ({ id, from: cur.get(id) ?? null, to: pos[id] ?? null }));

const stat = { plans: 0, bad: 0, badCut: 0, off: 0, jump: 0, cross: 0, stay: 0, hops: 0, ms: 0, msMax: 0, dur: 0 };
const run = (from, to, prev, cutAt, every = 2.7) => {
  const cur = from, ids = actors(cur, to.pos);
  const t0 = performance.now(), plan = M.planMotion(ids, [...prev.gutters, ...to.gutters]), ms = performance.now() - t0;
  stat.plans++; stat.ms += ms; stat.msMax = Math.max(stat.msMax, ms); stat.dur = Math.max(stat.dur, plan.dur);
  stat.stay += ids.filter((a) => a.from && a.to).length; stat.cross += plan.crossing.length; stat.hops += plan.hops.length;
  let last = cur, poses = new Map(), hit = 0;
  for (let t = 0; t <= (cutAt ?? plan.dur + 3); t += every) {      // off the planner's own 4 ms grid
    poses = new Map(ids.map((a) => [a.id, plan.at(a.id, t)]).filter(([, p]) => p && p.o > 0));
    if (overlaps(poses).length) hit++;
    if (last) for (const [id, p] of poses) { const q = last.get(id); if (q && p.o > 0.3 && q.o > 0.3 && Math.hypot(p.x - q.x, p.y - q.y) > 90) stat.jump++; }
    last = poses;
  }
  if (cutAt === undefined) for (const [id, p] of Object.entries(to.pos)) { const q = poses.get(id); if (!q || Math.hypot(q.x - p.x, q.y - p.y) > 0.01 || q.o !== 1 || q.s !== 1) stat.off++; }
  if (cutAt === undefined && poses.size !== Object.keys(to.pos).length) stat.off++;
  return { poses, hit };
};
const start = () => mutate({ root: { parent: null, order: 0, w: 90 } }, 26);
const rest = (l) => new Map(Object.entries(l.pos).map(([id, p]) => [id, { ...p, s: 1, o: 1 }]));
for (let k = 0; k < 500; k++) {
  const a = start(), la = layout(a), lb = layout(mutate(a, 1 + Math.floor(rnd() * 9)));
  if (run(rest(la), lb, la).hit) stat.bad++;
}
T.check('500 random changes of 1–9 edits: no two visible nodes ever overlap (every 2.7 ms)', !stat.bad, stat);
T.check('…everybody ends exactly at its place, nobody else is left', !stat.off, stat);
T.check('…and nobody visible jumps', !stat.jump, stat);
T.check('hops (fade out here, in there) are the exception: under 5 % of the nodes that stay', stat.hops < stat.stay * 0.05, stat);
console.log('         ', JSON.stringify(stat));
for (let k = 0; k < 120; k++) {
  let t = start(), l = layout(t), cur = rest(l);
  for (let j = 0; j < 8; j++) { t = mutate(t, 1 + Math.floor(rnd() * 4)); const n = layout(t); const r = run(cur, n, l, 8 + Math.floor(rnd() * 90)); if (r.hit) stat.badCut++; cur = r.poses; l = n; }
  run(cur, l, l);
}
T.check('120 fast scrubs (each plan cut off after 8–100 ms): no overlap either', !stat.badCut, stat);
T.check('…and the last one still ends exactly right', !stat.off, stat);
T.check('a plan is cheap (mean under 8 ms)', stat.ms / stat.plans < 8, stat);
console.log('         ', JSON.stringify(stat));
{
  // a very tall tree, nodes sent from one end to the other: hundreds of rows in a few hundred ms, looked at every 0.25 ms
  let hit = 0; const before = stat.off;
  for (let k = 0; k < 6; k++) {
    const a = { root: { parent: null, order: 0, w: 90 } }; for (let j = 0; j < 160; j++) a['r' + j] = { parent: 'root', order: j, w: 80 + (j * 37) % 90 };
    const b = structuredClone(a); b['r' + (3 + k)].order = 150.5; b['r' + (140 + k)].order = 2.5; delete b['r' + (60 + k)];
    const la = layout(a), lb = layout(b); hit += run(rest(la), lb, la, undefined, 0.25).hit;
  }
  T.check('160 rows, two nodes swapped end to end: nothing slips through between two moments', !hit && stat.off === before, hit);
}
{
  // far more intents than anybody has: still no stall, still right
  const before = { ...stat }; let worst = 0;
  for (let k = 0; k < 12; k++) {
    const a = mutate({ root: { parent: null, order: 0, w: 90 } }, 230), la = layout(a), lb = layout(mutate(a, 9)), t0 = performance.now();
    M.planMotion(actors(rest(la), lb.pos), [...la.gutters, ...lb.gutters]); worst = Math.max(worst, performance.now() - t0);
    if (run(rest(la), lb, la).hit) stat.bad++;
  }
  T.check('80-odd intents, 9 edits at once: no overlap, ends right', stat.bad === before.bad && stat.off === before.off);
  console.log('          worst plan', Math.round(worst), 'ms');
}
T.done();
