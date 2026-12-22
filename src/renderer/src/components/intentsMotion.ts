// How the intents canvas gets from one tree to the next (T-766). Pure: boxes
// in, a plan out; intentsMap.ts draws it. tests/intents/motion-plan.mjs runs
// it on random trees.
//
// The rule is that no two visible nodes are ever on top of one another, at
// any moment of the transition:
//
//   leaving   fades out where it is; whoever needs its place waits for that
//   staying   goes straight from its old place to its new one, all on the
//             same clock — nodes that keep their order can't meet that way
//   crossing  a node whose straight way would run over another one leaves
//             its column, travels in the gap between two columns (shrunk to
//             fit it if need be), and enters at its new row
//   new       fades in at its place, once that place is free for good
//
// If its place is still taken it waits in the gap. One with no free way at all
// (very rare) fades out and in again at its new place ("hop") rather than run
// over the others.
//
// A plan starts from what is on screen now, half-way states included, so a
// transition can be replaced at any moment: since every moment is free of
// overlaps, the next plan starts from one.

/** A node's box: left edge, vertical centre, unscaled size. */
export interface Box { x: number; y: number; w: number; h: number }
/** …as drawn: scaled about its left edge's middle, with an opacity. */
export interface Pose extends Box { s: number; o: number }
/** `waited`: ms a node not on screen yet has been wanted for (by the plans this one replaces). */
export interface Actor { id: string; from: Pose | null; to: Box | null; waited?: number }
/** A gap between two columns. */
export interface Gutter { x0: number; x1: number }
export interface Plan {
  dur: number;
  /** Where `id` is at `t` ms (null: not in this plan). */
  at: (id: string, t: number) => Pose | null;
  /** Its lines may stay attached all the way (it goes straight). */
  straight: (id: string) => boolean;
  /** When it has arrived (new: when it starts to show). */
  arrives: (id: string) => number;
  crossing: string[];
  hops: string[];
}

export const OUT_MS = 90, MOVE_MS = 260, LONG_MS = 560, IN_MS = 130;
/** Below this opacity a node counts as not there. */
export const SEEN = 0.04;
const STEP = 4;         // ms between the moments checked
const COARSE = 8;       // …and a way is tried at every 8th of them first
const MS_PER_PX = 0.6;  // a crossing node's pace
const DETOUR = 1.5, SHRINK = 150;   // …what a px of going round, and shrinking, count against that
const WAIT = 350, STUCK = 1e5, GOOD = 220;     // …having to wait in a gap, or no way at all; and how far from its best way each may be to stop looking
const TRIES = 1200, TRIES_ALL = 8000;   // ways tried per attempt / per round before settling for less
const CLEAR = 3;        // px kept between two boxes
const LANE_PAD = 5;     // px kept between a gap's edge and a node travelling in it

interface P { x: number; y: number; s: number }
interface Track {
  id: string; w: number; h: number;
  pts: P[]; len: number[]; t0: number; t1: number;
  /** Opacity ramps: [t, o] in order, linear between. */
  o: Array<[number, number]>;
  hop?: number;         // the moment a hop changes place
  /** Stops at point `k` of the way from `there` until `on`. */
  hold?: { k: number; there: number; on: number };
  cells: Float32Array;  // x0, x1, y0, y1 per moment (x1 < x0: not visible)
}

// Fast at the start: a plan replaced over and over (a drag along the
// timeline) must still get somewhere between two replacements.
const ease = (k: number): number => 1 - (1 - k) * (1 - k);

function opacityAt(o: Track['o'], t: number): number {
  if (t <= o[0][0]) return o[0][1];
  for (let k = 1; k < o.length; k++) {
    const [ta, a] = o[k - 1], [tb, b] = o[k];
    if (t <= tb) return tb > ta ? a + (b - a) * (t - ta) / (tb - ta) : b;
  }
  return o[o.length - 1][1];
}
function poseAt(tr: Track, t: number): Pose {
  const o = opacityAt(tr.o, t), last = tr.pts[tr.pts.length - 1];
  if (tr.hop !== undefined) return { w: tr.w, h: tr.h, o, ...(t < tr.hop ? tr.pts[0] : last) };
  const total = tr.len[tr.len.length - 1];
  const part = (a: number, b: number): number => (b > a ? Math.min(1, Math.max(0, (t - a) / (b - a))) : t >= b ? 1 : 0);
  const k = part(tr.t0, tr.t1);
  if (k >= 1 || !total) return { w: tr.w, h: tr.h, o, ...(k > 0 || !total ? last : tr.pts[0]) };
  const h = tr.hold, stop = h ? tr.len[h.k] : 0;
  const d = !h ? ease(k) * total : t < h.on ? ease(part(tr.t0, h.there)) * stop : stop + ease(part(h.on, tr.t1)) * (total - stop);
  let i = 1; while (i < tr.len.length - 1 && tr.len[i] < d) i++;
  const a = tr.pts[i - 1], b = tr.pts[i], span = tr.len[i] - tr.len[i - 1], u = span ? (d - tr.len[i - 1]) / span : 1;
  return { w: tr.w, h: tr.h, o, x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, s: a.s + (b.s - a.s) * u };
}
function track(id: string, w: number, h: number, way: P[], t0: number, t1: number, o: Track['o'], hop?: number): Track {
  const pts = way.map((p) => ({ x: p.x, y: p.y, s: p.s })), len = [0];
  for (let k = 1; k < pts.length; k++) len.push(len[k - 1] + Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y, (pts[k].s - pts[k - 1].s) * w));
  return { id, w, h, pts, len, t0, t1, o, hop, cells: NONE };
}
const NONE = new Float32Array(0);
/** Where it is at each checked moment, filled in for a track that is kept. */
function fix(tr: Track, moments: number): Track {
  if (tr.cells.length) return tr;
  tr.cells = new Float32Array(moments * 4);
  for (let m = 0; m < moments; m++) {
    const p = poseAt(tr, m * STEP), c = m * 4;
    if (p.o <= SEEN) { tr.cells[c] = 1; tr.cells[c + 1] = 0; continue; }
    tr.cells[c] = p.x; tr.cells[c + 1] = p.x + tr.w * p.s; tr.cells[c + 2] = p.y - tr.h * p.s / 2; tr.cells[c + 3] = p.y + tr.h * p.s / 2;
  }
  return tr;
}
/**
 * Are two boxes on top of one another at moment `c`, or on the way from there
 * to the next? Between two moments both go (all but) straight, so one passes
 * the other's place along a line: a long way at speed can't slip through.
 */
function touch(A: Float32Array, B: Float32Array, c: number): boolean {
  if (A[c] > A[c + 1] || B[c] > B[c + 1]) return false;
  // how far apart, per side (all four negative: on top of one another), now and at the next moment
  const l = B[c] - A[c + 1] - CLEAR, r = A[c] - B[c + 1] - CLEAR, u = B[c + 2] - A[c + 3] - CLEAR, d = A[c + 2] - B[c + 3] - CLEAR;
  if (l < 0 && r < 0 && u < 0 && d < 0) return true;
  const n = c + 4;
  if (n >= A.length || A[n] > A[n + 1] || B[n] > B[n + 1]) return false;
  const l2 = B[n] - A[n + 1] - CLEAR; if (l >= 0 && l2 >= 0) return false;
  const r2 = A[n] - B[n + 1] - CLEAR; if (r >= 0 && r2 >= 0) return false;
  const u2 = B[n + 2] - A[n + 3] - CLEAR; if (u >= 0 && u2 >= 0) return false;
  const d2 = A[n + 2] - B[n + 3] - CLEAR; if (d >= 0 && d2 >= 0) return false;
  // from the last side to close to the first to open again
  const shut = (g: number, h: number): number => (g >= 0 ? g / (g - h) : 0), open = (g: number, h: number): number => (g < 0 && h >= 0 ? g / (g - h) : 1);
  return Math.max(shut(l, l2), shut(r, r2), shut(u, u2), shut(d, d2)) < Math.min(open(l, l2), open(r, r2), open(u, u2), open(d, d2));
}
let lastHit = 0;          // where the way before this one failed: the next often fails there too
/** Is this way free of everybody in `others`? Coarse moments first: most ways fail there. */
function free(tr: Track, others: readonly Track[], moments: number): boolean {
  const at = (m: number): boolean => {
    const p = poseAt(tr, m * STEP);
    if (p.o <= SEEN) return true;
    const x0 = p.x - CLEAR, x1 = p.x + tr.w * p.s + CLEAR, y0 = p.y - tr.h * p.s / 2 - CLEAR, y1 = p.y + tr.h * p.s / 2 + CLEAR, c = m * 4;
    for (const o of others) { const B = o.cells; if (B[c] <= B[c + 1] && x0 < B[c + 1] && B[c] < x1 && y0 < B[c + 3] && B[c + 2] < y1) { lastHit = m; return false; } }
    return true;
  };
  if (lastHit < moments && !at(lastHit)) return false;
  for (let m = 0; m < moments; m += COARSE) if (!at(m)) return false;
  fix(tr, moments);
  return !others.some((o) => lastMeeting(tr, o) >= 0);
}
/** Last checked moment at (or right after) which the two are on top of one another, or -1. */
function lastMeeting(a: Track, b: Track): number {
  for (let c = a.cells.length - 4; c >= 0; c -= 4) if (touch(a.cells, b.cells, c)) return c / 4;
  return -1;
}
const meet = (a: Track, b: Track): boolean => lastMeeting(a, b) >= 0;

export function planMotion(actors: readonly Actor[], gutters: readonly Gutter[]): Plan {
  const shown = (p: Pose | null): p is Pose => !!p && p.o > SEEN;
  const leaving = actors.filter((a) => !a.to && shown(a.from));
  const here = actors.filter((a) => shown(a.from));
  // A longer name (or count) makes a node wider at once. Half-way between two
  // columns there may be no room for that: it then starts scaled to the width it had.
  const staying = here.filter((a) => a.to).map((a): Actor => {
    const f = a.from!, w = a.to!.w, h = a.to!.h;
    if (w <= f.w) return a;
    const over = here.some((b) => {
      if (b === a) return false;
      const g = b.from!, gw = Math.max(g.w, b.to?.w ?? 0);
      return f.x < g.x + gw * g.s + CLEAR && g.x < f.x + w * f.s + CLEAR && Math.abs(f.y - g.y) < (h * f.s + g.h * g.s) / 2 + CLEAR;
    });
    return over ? { ...a, from: { ...f, s: f.s * f.w / w } } : a;
  });
  const fresh = actors.filter((a) => a.to && !shown(a.from));
  const moments = Math.ceil((OUT_MS + 420 + LONG_MS + IN_MS) / STEP) + 2;   // past the latest any of them can end

  const kept = (tr: Track): Track => fix(tr, moments);
  const gone = leaving.map((a) => kept(track(a.id, a.from!.w, a.from!.h, [a.from!], 0, 0, [[0, a.from!.o], [OUT_MS * a.from!.o, 0]])));
  const goneBy = Math.max(0, ...leaving.map((a) => OUT_MS * a.from!.o));
  // One that was still fading in (or out, and is wanted again) finishes that on the way.
  const rise = (p: Pose): Track['o'] => (p.o < 1 ? [[0, p.o], [IN_MS * (1 - p.o), 1]] : [[0, 1]]);
  const end = (a: Actor): P => ({ x: a.to!.x, y: a.to!.y, s: 1 });
  const straight = (a: Actor, t0: number): Track => kept(track(a.id, a.to!.w, a.to!.h, [a.from!, end(a)], t0, t0 + MOVE_MS, rise(a.from!)));

  // Who can go straight: drop the node that meets the most others until none meet.
  const direct = new Map(staying.map((a) => [a.id, straight(a, 0)]));
  const cross: Actor[] = [];
  const list = [...direct.values()], hits = new Map<string, Set<string>>(list.map((t) => [t.id, new Set()]));
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    if (meet(list[i], list[j])) { hits.get(list[i].id)!.add(list[j].id); hits.get(list[j].id)!.add(list[i].id); }
  }
  const way = (id: string): number => { const t = direct.get(id)!; return t.len[t.len.length - 1]; };
  for (;;) {
    const [worst, met] = [...hits].reduce((a, b) => ((b[1].size - a[1].size || way(b[0]) - way(a[0])) > 0 ? b : a), [...hits][0] ?? ['', new Set<string>()]);
    if (!met.size) break;
    for (const id of met) hits.get(id)!.delete(worst);
    hits.delete(worst); direct.delete(worst); cross.push(staying.find((a) => a.id === worst)!);
  }

  const lo = Math.min(0, ...actors.flatMap((a) => [a.from?.y ?? 0, a.to?.y ?? 0])) - 40;
  const hi = Math.max(0, ...actors.flatMap((a) => [a.from?.y ?? 0, a.to?.y ?? 0])) + 40;
  /** The last resort before a hop: step out into a gap, wait there for the place to come free, step in. */
  const waits = (a: Actor): Track[] => waysOf.get(a.id)!.filter((w) => w.start === 0 && w.pts.length === 4).slice(0, 10).flatMap(({ pts }) => [0, 120, 240].flatMap((start) => [280, 400, 520].flatMap((on) => {
    const there = start + 220; if (there > on) return [];
    const tr = track(a.id, a.to!.w, a.to!.h, pts, start, on + 160, rise(a.from!));
    tr.hold = { k: 2, there, on };
    return [tr];
  })));
  /** The ways a crossing node may take and when it may set out, the best looking first: a short wait beats a long way round. */
  const ways = (a: Actor): Array<{ start: number; pts: P[]; cost: number }> => {
    const f = a.from!, e = end(a), w = a.to!.w, out: P[][] = [[f, e]];
    // Just past the ones between its two rows, on either side: the shortest way round a neighbour.
    const top = Math.min(f.y, e.y) - 20, low = Math.max(f.y, e.y) + 20, x0 = Math.min(f.x, e.x), x1 = Math.max(f.x, e.x) + w;
    const by = staying.filter((b) => b.id !== a.id).flatMap((b) => [{ ...b.from!, w: b.to!.w }, b.to!]).filter((b) => b.y > top && b.y < low && b.x < x1 && b.x + b.w > x0);
    const right = Math.max(...by.map((b) => b.x + b.w)) + LANE_PAD, left = Math.min(...by.map((b) => b.x)) - LANE_PAD;
    const beside: P[] = by.length ? [1, 0.8, 0.6].flatMap((s) => [{ x: right, y: 0, s }, { x: left - w * s, y: 0, s }]) : [];
    const lanes = [...beside, ...gutters.flatMap((g): P[] => {
      const room = g.x1 - g.x0 - 2 * LANE_PAD, s = Math.min(1, room / w);
      const lane = [{ x: g.x0 + LANE_PAD + Math.min(8, (room - w * s) / 2), y: 0, s: Math.max(s, 0.4) }];
      // Too wide for the gap: it may still pass at a readable size where the nodes beside it are short.
      if (s < 0.8) lane.push({ x: g.x0 + LANE_PAD, y: 0, s: 0.8 }, { x: g.x1 - LANE_PAD - w * 0.8, y: 0, s: 0.8 });
      return lane;
    })].sort((p, q) => (Math.abs(p.x - f.x) + Math.abs(p.x - e.x)) - (Math.abs(q.x - f.x) + Math.abs(q.x - e.x))).filter((l, k, all) => !all.slice(0, k).some((p) => Math.abs(p.x - l.x) < 8 && p.s === l.s)).slice(0, 14);
    for (const l of lanes) out.push([f, { ...l, y: f.y }, { ...l, y: e.y }, e]);
    const near = lanes.slice(0, 4);
    for (const l of near) for (const m of near) if (l !== m) {
      for (const y of [f.y, e.y, lo, hi]) out.push([f, { ...l, y: f.y }, { ...l, y }, { ...m, y }, { ...m, y: e.y }, e]);
    }
    const px = (pts: P[]): number => pts.reduce((n, p, k) => (k ? n + Math.hypot(p.x - pts[k - 1].x, p.y - pts[k - 1].y) : 0), 0);
    const beeline = Math.hypot(e.x - f.x, e.y - f.y);
    const cost = (start: number, pts: P[]): number => {
      const d = px(pts), least = Math.min(...pts.map((p) => p.s));
      return start + d * MS_PER_PX + Math.max(0, d - beeline - 150) * DETOUR + (1 - least) * SHRINK;
    };
    return [0, 60, 120, 200, 300, 420].flatMap((start) => out.map((pts) => ({ start, pts, cost: cost(start, pts) }))).sort((p, q) => p.cost - q.cost);
  };

  const waysOf = new Map(cross.map((a) => [a.id, ways(a)]));
  // The same ways, whoever sets out first: leaves the columns empty sooner, which a crowded change needs.
  const earliest = new Map([...waysOf].map(([id, w]) => [id, [...w].sort((p, q) => p.start - q.start || p.cost - q.cost)]));
  let all = 0;
  const budget = Math.min(TRIES_ALL, 120000 / staying.length);      // each try is dearer the more there are
  const hopping = new Set<string>();
  /** The first half of a hop: out of the way, at once. */
  const fade = (a: Actor): Track => kept(track(a.id, a.from!.w, a.from!.h, [a.from!], 0, 0, [[0, a.from!.o], [OUT_MS * a.from!.o, 0]]));
  /** One attempt: the straight ones start `wait` ms late, the crossing ones find their way around everybody placed so far. */
  const attempt = (wait: number, order: Actor[], best1st: boolean, limit: number): { tracks: Track[]; stuck: string[]; cost: number } => {
    const out = [...gone, ...cross.filter((a) => hopping.has(a.id)).map(fade)];
    let go = staying.filter((a) => direct.has(a.id)).map((a) => (wait ? straight(a, wait) : direct.get(a.id)!));
    if (out.some((g) => go.some((d) => meet(d, g)))) {
      const clear = Math.max(goneBy, OUT_MS) + wait;
      go = staying.filter((a) => direct.has(a.id)).map((a) => straight(a, clear));
    }
    const tracks = [...out, ...go], stuck: string[] = []; let tries = 0, total = wait * go.length * 0.2;
    for (const a of order) {
      if (total + stuck.length * STUCK >= limit) return { tracks, stuck, cost: Infinity };
      let best: Track | null = null;
      for (const { start, pts, cost } of (best1st ? waysOf : earliest).get(a.id)!) {
        if (++tries > TRIES || ++all > budget || (best1st && total + cost >= limit)) break;
        const tr = track(a.id, a.to!.w, a.to!.h, pts, start, start, rise(a.from!));
        tr.t1 += pts.length > 2 ? Math.min(LONG_MS, Math.max(MOVE_MS, tr.len[tr.len.length - 1] * MS_PER_PX)) : MOVE_MS;
        if (free(tr, tracks, moments)) { best = kept(tr); total += cost; break; }
      }
      if (!best) for (const tr of waits(a)) if (free(tr, tracks, moments)) { best = kept(tr); total += WAIT; break; }
      if (best) tracks.push(best); else stuck.push(a.id);
    }
    return { tracks, stuck, cost: total + stuck.length * STUCK };
  };

  let tracks: Track[] = [];
  for (;;) {
    const down = cross.filter((a) => !hopping.has(a.id)).sort((a, b) => a.from!.y - b.from!.y), up = [...down].reverse();
    let got: ReturnType<typeof attempt> | null = null;
    all = 0;
    // All of them, for the best looking: the first that merely works may send somebody round the whole tree.
    const ideal = down.reduce((n, a) => n + waysOf.get(a.id)![0].cost + GOOD, 0);
    search: for (const wait of down.length ? [0, 100, 200] : [0]) for (const best1st of down.length ? [true, false] : [true]) {
      let order = down;
      for (let turn = 0; turn < (down.length > 1 ? 4 : 1); turn++) {
        const r = attempt(wait, order, best1st, got ? got.cost : Infinity);
        if (!got || r.cost < got.cost) got = r;
        if (got.cost <= ideal || all > budget) break search;
        // Whoever found no way chooses first next time.
        const last = new Set(r.stuck);
        order = last.size ? [...order.filter((a) => last.has(a.id)), ...order.filter((a) => !last.has(a.id))] : up;
        if (!last.size && turn) break;
      }
    }
    if (!got!.stuck.length) { tracks = got!.tracks; break; }
    hopping.add(got!.stuck[0]);                          // one at a time: with it gone the others may find a way
  }

  /** From when on a place is free of everybody for good (the moment after the last touch). */
  const freeFrom = (box: Box, id: string): number => {
    const still = kept(track(id, box.w, box.h, [{ x: box.x, y: box.y, s: 1 }], 0, 0, [[0, 1]]));
    return (Math.max(-1, ...tracks.map((t) => (t.id === id ? -1 : lastMeeting(still, t)))) + 1) * STEP;
  };
  const back = cross.filter((a) => hopping.has(a.id)).map((a) => {
    const off = OUT_MS * a.from!.o, at = Math.max(off, freeFrom(a.to!, a.id));
    return kept(track(a.id, a.to!.w, a.to!.h, [a.from!, end(a)], 0, at, [[0, a.from!.o], [off, 0], [at, 0], [at + IN_MS, 1]], at));
  });
  tracks = [...tracks.filter((t) => !hopping.has(t.id)), ...back];
  const moved = tracks.some((t) => t.len[t.len.length - 1] > 1);
  for (const a of fresh) {
    const at = Math.max(moved ? MOVE_MS * 0.45 - (a.waited ?? 0) : 0, 0, freeFrom(a.to!, a.id));
    tracks.push(kept(track(a.id, a.to!.w, a.to!.h, [end(a)], at, at, [[at, 0], [at + IN_MS, 1]])));
  }

  const byId = new Map(tracks.map((t) => [t.id, t]));
  const dur = Math.max(0, ...tracks.map((t) => Math.max(t.len[t.len.length - 1] ? t.t1 : 0, t.o.length > 1 ? t.o[t.o.length - 1][0] : 0)));
  return {
    dur,
    at: (id, t) => { const tr = byId.get(id); return tr ? poseAt(tr, t) : null; },
    straight: (id) => direct.has(id),
    arrives: (id) => byId.get(id)?.t1 ?? 0,
    crossing: cross.map((a) => a.id),
    hops: [...hopping],
  };
}
