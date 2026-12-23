// The intents mind map (T-743) — an imperative canvas engine mounted into
// the `intents` tab by IntentsView.tsx. Ported from the owner-approved
// prototype (yCal-intents-prototype.html): same layout, gestures and drop
// zones, but driven by the REAL stores:
//
//   tree       intents.json as main holds it (stateFromLww) — the LWW
//              files are the current state
//   meetings   per node, from event assignments resolved through the merge
//              alias (mergedInto keys; event-intents.json untouched)
//   writes     every edit is a draft op sent through host.applyGroup
//
// Gestures: drag a node into another node's child lane = move under (rebase);
// hold over a node's body (dwell) then confirm = merge; drag between two
// siblings = reorder (or move + place); drag the right-side handle to empty
// space = fork; double-click / Enter = rename; ⌫ = archive.
//
// Draft: every edit is STAGED (DRAFT, a list of op bodies) and shown on the
// canvas as the current tree with the draft applied on top; nothing is
// written until Apply sends the whole draft as ONE batch (one history entry). ⌘Z pops the last draft
// change (empty draft → IntentsUndo), ⇧⌘Z re-stages it (→ IntentsRedo).
// Back-and-forth edits cancel out (A moved X→Y then back to X = no change).
//
// History: a timeline under the canvas with one marker per recorded entry
// (faded when undone), weekly filed-meeting bars, and a playhead. Scrubbing
// or clicking a marker shows the tree as it was then — the current files
// with every later entry walked back (historyAt) — read-only; the draft is
// kept but hidden.
//
// Keys are handled on the root element only (the tab must have focus) and
// never when an input is focused; consumed keys stop propagating so App's
// window shortcuts don't see them.

import {
  INTENT_COLORS, aliasCycleIds, newIntentId, resolveAssignment,
} from '@shared/intents';
import {
  applyBodies, carryItems, cycleResolveBodies, historyAt, stateFromLww, undoneSet,
  type CarryRequest, type HistoryEntry, type IntentOp, type IntentOpBody, type ReplayState,
} from '@shared/intentOps';
import { IN_MS, OUT_MS, SEEN, planMotion, type Actor, type Gutter, type Plan, type Pose } from './intentsMotion';

type Body = IntentOpBody;
type Result = { ok: true; notice?: string; id?: string; unrecorded?: true } | { ok: false; error: string };
/** Toast when an Apply landed but its history entry could not be written. */
export const UNRECORDED_MSG = 'Applied, but this step can’t be undone';

export interface MapEvent { id: string; rec: string | null; start: number; end: number; title?: string }

/**
 * One meeting a fork can bring along: a single event (`e|<id>`), or a whole
 * series governed by its `s|<recurringEventId>` rule — never one occurrence
 * of a ruled series (that would silently split it).
 */
export interface CarryCand { key: string; series: boolean; n: number; title: string; last: number }

/** History view: what the timeline can't know (unrecorded edits) and can't count (unloaded meetings). */
export const HISTORY_NOTICE = 'Edits from older builds or unsynced Macs may be missing · counts ~60 days';

export interface MapData {
  /** Recorded history entries as timeline ops, sorted (same index as `entries`). */
  sorted: IntentOp[];
  /** The history entries themselves (walked back for past views). */
  entries: HistoryEntry[];
  /** intents.json now — the current tree. */
  intents: unknown;
  /** event-intents.json (LWW) — assignments, resolved through each view's alias. */
  assign: unknown;
  events: MapEvent[];
  canUndo: boolean;
  canRedo: boolean;
  /** Notes split by intent: which intents are formats, and how many parts each one has. Null = off. */
  split?: { formats: ReadonlySet<string>; parts: ReadonlyMap<string, number> } | null;
}

export interface MapHost {
  applyGroup: (ops: Body[], carry?: CarryRequest[]) => Promise<Result>;
  undo: (target?: string) => Promise<Result>;
  redo: () => Promise<Result>;
  /** Selection changed by the user (click, Esc, rename, archive…). Not called for a history view clearing it. */
  onSelect?: (id: string | null) => void;
  /** History playback entered (true) / left (false). */
  onPast?: (past: boolean) => void;
}

export interface MapHandle {
  update: (d: MapData) => void;
  /** Set the selection from outside (the side panel's ×), without calling onSelect. */
  select: (id: string | null) => void;
  destroy: () => void;
}

interface N {
  id: string; name: string; parent: string | null; color: string;
  archived: boolean; mergedInto: string | null; order: number; n: number; min: number;
}
interface St { nodes: Map<string, N>; alias: Record<string, string> }
interface Item {
  id: string; name: string; lp: string | null; order: number; color?: string;
  n: number; min: number; ghost?: boolean; mergedInto?: string | null; cycle?: boolean;
  hub?: boolean; pending?: boolean; w: number; h: number;
}
interface Pos {
  id: string; x: number; y: number; w: number; h: number; d: number;
  top: number; bot: number; colR: number; kids: string[]; parent: string | null;
}
interface Rect { x0: number; x1: number; y0: number; y1: number }
interface Slot extends Rect { parent: string; before: string | null; after: string | null; order: number }
interface Layout {
  pos: Map<string, Pos>; lanes: Map<string, Rect>; slots: Slot[];
  colX: number[]; colW: number[]; byId: Map<string, Item>;
}
type Cand =
  | { kind: 'none'; self?: boolean; id?: undefined }
  | { kind: 'merge' | 'rebase' | 'invalid' | 'same'; id: string }
  | { kind: 'slot'; id: string; slot: Slot };
interface Drag {
  mode: 'node' | 'fork' | 'pan' | 'ro';
  sp: { x: number; y: number };
  id?: string; src?: string; started?: boolean; sub?: Set<string>;
  tx0?: number; ty0?: number; cand?: Cand; armed?: boolean; armT?: number; tok?: object;
  w?: { x: number; y: number }; p?: { x: number; y: number }; over?: string | null;
}

const ROOT = '__root';
const MERGE_DWELL = 420;   // ms the pointer must rest on a node before a merge arms
const ROW = 44, GROUP_GAP = 16, GAP = 96, PENDING_ROW = 60;
const MAX_NAME = 80;
const DAY = 864e5;
const CAM_MS = 300;
const MAX_PACE = 3;
const LINE_OUT_MS = 50;
const NEAR = 20;           // px from its place at which a node gets its lines
const fmtDate = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const fmtShort = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const fmtTime = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
/** Timeline glyph per op kind; kinds without one get no marker. */
const MARK: Record<string, string> = { fork: 'fork', merge: 'merge', move: 'rebase', archive: 'end', create: 'new', rename: 'rename', group: 'group' };
const esc = (s: unknown): string => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

// ── replay → view state ───────────────────────────────────────────────────

function isUnder(st: St, id: string, anc: string): boolean {
  let c = st.nodes.get(id); const seen = new Set<string>();
  while (c && c.parent && !seen.has(c.id)) { seen.add(c.id); if (c.parent === anc) return true; c = st.nodes.get(c.parent); }
  return false;
}
function effArchived(st: St, id: string): boolean {
  let c = st.nodes.get(id), k = 0;
  while (c && k++ < 999) { if (c.archived) return true; c = c.parent ? st.nodes.get(c.parent) : undefined; }
  return false;
}
function depthOf(st: St, id: string): number {
  let d = 1, c = st.nodes.get(id), k = 0;
  while (c && c.parent && k++ < 999) { d++; c = st.nodes.get(c.parent); }
  return d;
}

/** A replay as the canvas reads it, with meeting counts (events ended by `tMax`). */
function toSt(rs: ReplayState, data: MapData, tMax = Infinity): St {
  const nodes = new Map<string, N>();
  for (const x of rs.nodes.values()) {
    if (!x.name.trim()) continue;
    nodes.set(x.id, { id: x.id, name: x.name, parent: x.parent, color: x.color, archived: x.archived, mergedInto: x.mergedInto, order: x.order, n: 0, min: 0 });
  }
  for (const x of nodes.values()) if (x.parent && !nodes.has(x.parent)) x.parent = null;
  for (const e of data.events) {
    if (e.end > tMax) continue;
    const a = resolveAssignment(data.assign, e.id, e.rec, rs.alias);
    if (a.state !== 'filed') continue;
    for (const id of a.ids) { const x = nodes.get(id); if (x) { x.n++; x.min += Math.max(0, e.end - e.start) / 60000; } }
  }
  return { nodes, alias: rs.alias };
}

// ── op helpers ────────────────────────────────────────────────────────────

/** Would `op` take effect on `st`? Mirrors replay's guards plus what the UI refuses. */
export function opValid(st: St, op: Body): boolean {
  const g = (id: string | null | undefined) => (id ? st.nodes.get(id) : undefined);
  const alive = (id: string | null | undefined) => !!id && !!g(id) && !effArchived(st, id);
  switch (op.kind) {
    case 'fork': return !g(op.node) && alive(op.parent);
    case 'create': return !g(op.node) && (!op.parent || alive(op.parent));
    case 'rename': case 'archive': case 'color': case 'reorder': return alive(op.node);
    case 'unarchive': { const x = g(op.node); return !!x && x.archived && (!x.parent || alive(x.parent)); }
    case 'move': return alive(op.node) && (op.parent == null || (alive(op.parent) && op.parent !== op.node && !isUnder(st, op.parent, op.node)));
    case 'merge': return alive(op.node) && alive(op.into) && op.node !== op.into && !isUnder(st, op.into, op.node);
  }
  return true;
}
/** Node ids an op changes (marks / highlights). */
export function opTouches(op: Body): string[] {
  switch (op.kind) {
    case 'merge': return [op.node, op.into];
    case 'group': return op.ops.flatMap(opTouches);
    case 'fork': case 'create': case 'rename': case 'move': case 'archive': case 'unarchive': case 'color': case 'reorder': return [op.node];
  }
  return [];
}
function nameIn(st: St, id: string | null): string { return id == null ? 'My intents' : (st.nodes.get(id)?.name ?? id); }
/** Plain-words description of an op given the state just before it. */
export function opDesc(st: St, op: Body): { html: string; plain: string } {
  const nm = (id: string | null) => nameIn(st, id);
  const B = (s: string) => `<b>${esc(s)}</b>`, Q = (s: string) => `“${s}”`;
  switch (op.kind) {
    case 'move': return { html: `Moved ${B(nm(op.node))} under ${B(nm(op.parent))}`, plain: `Moved ${Q(nm(op.node))} under ${Q(nm(op.parent))}` };
    case 'reorder': return { html: `Reordered ${B(nm(op.node))}`, plain: `Reordered ${Q(nm(op.node))}` };
    case 'merge': return { html: `Merged ${B(nm(op.node))} into ${B(nm(op.into))}`, plain: `Merged ${Q(nm(op.node))} into ${Q(nm(op.into))}` };
    case 'fork': return { html: `Forked ${B(op.name)} from ${B(nm(op.parent))}`, plain: `Forked ${Q(op.name)} from ${Q(nm(op.parent))}` };
    case 'create': return { html: `Created ${B(op.name)}${op.parent ? ` under ${B(nm(op.parent))}` : ''}`, plain: `Created ${Q(op.name)}` };
    case 'rename': return { html: `Renamed ${B(nm(op.node))} → ${B(op.name)}`, plain: `Renamed ${Q(nm(op.node))} → ${Q(op.name)}` };
    case 'archive': return { html: `Archived ${B(nm(op.node))}`, plain: `Archived ${Q(nm(op.node))}` };
    case 'unarchive': return { html: `Unarchived ${B(nm(op.node))}`, plain: `Unarchived ${Q(nm(op.node))}` };
    case 'color': return { html: `Recolored ${B(nm(op.node))}`, plain: `Recolored ${Q(nm(op.node))}` };
  }
  return { html: esc(op.kind), plain: op.kind };
}
function cleanName(s: string): string {
  return s.replace(/\s+/g, ' ').trim().replace(/__([A-Z][A-Z0-9_]*)__/g, '_$1_').slice(0, MAX_NAME);
}

// ── skeleton ──────────────────────────────────────────────────────────────

const SKELETON = `
<div class="sh"></div>
<div class="cv">
  <div class="world">
    <svg class="edges"></svg>
    <div class="ind-rebase"></div>
    <div class="ind-slot"></div>
    <div class="ind-merge"><div class="pg"><i></i></div></div>
    <svg class="overlay" style="z-index:3"></svg>
  </div>
  <div class="chip"></div>
  <div class="legend">
    <b>Gestures</b> · drag a node <b class="g">onto</b> another and hold → <b class="g">merge</b><br>
    drag a node <b class="r">to the right of</b> another (its child column) → <b class="r">move under</b> · <b class="r">between</b> siblings → reorder<br>
    drag the ○ handle to empty space → <b>fork</b> · double-click / ↵ rename · ⌫ archive · ⌘Z undo<br>
    edits stay <b class="d">pending</b> until you <b>Apply</b> them
  </div>
  <div class="zoom"><button class="btn" data-z="fit">Fit</button><button class="btn" data-z="out">−</button><button class="btn" data-z="pct">100%</button><button class="btn" data-z="in">+</button></div>
  <div class="toast"></div>
</div>
<div class="sc">
  <div class="sch"></div>
  <svg class="tl"></svg>
  <div class="tip2"></div>
</div>`;

export function mountIntentsMap(root: HTMLElement, host: MapHost, initial: MapData): MapHandle {
  root.innerHTML = SKELETON;
  root.classList.add('with-tl');
  const q = <T extends Element = HTMLElement>(sel: string): T => root.querySelector(sel) as T;
  const sh = q('.sh'), cv = q('.cv'), world = q('.world');
  const edgesSvg = q<SVGSVGElement>('.edges'), overlay = q<SVGSVGElement>('.overlay');
  const chip = q('.chip'), indR = q('.ind-rebase'), indS = q('.ind-slot'), indM = q('.ind-merge'), toastEl = q('.toast'), legend = q('.legend');
  const zPct = q('[data-z="pct"]');

  let data = initial;
  /** The tree now (the LWW file), or with `extra` draft ops on top. */
  const nowState = (extra: Body[] = []): ReplayState => {
    const st = stateFromLww(data.intents);
    if (extra.length) applyBodies(st, extra, (data.sorted.length ? data.sorted[data.sorted.length - 1].t : 0) + 1);
    return st;
  };
  /** Entry ids currently undone (faded markers). */
  const undone = (): Set<string> => undoneSet(data.entries);
  let BASE: St = toSt(nowState(), data);   // last applied state
  let LIVE: St = BASE;                                  // what the canvas edits
  let SEL: string | null = null;
  let STALE = false;   // a render was skipped while hidden
  let EDIT: { id: string; pending?: boolean } | null = null;
  let PENDING: { id: string; kind: 'fork' | 'create'; parent: string | null; color: string; cands: CarryCand[]; bring: string[] } | null = null;
  const DCARRY = new Map<string, CarryRequest[]>();   // fork node → meetings it brings (used while that fork is in DRAFT)
  let BUBBLE: { src: string; dst: string; el: HTMLElement } | null = null;
  let PALETTE: HTMLElement | null = null;
  let DRAG: Drag | null = null;
  let SHOW_ARCH = false;
  let QUERY = '';
  let BUSY = false;
  let DRAFT: Body[] = [];          // staged ops, oldest first (not written anywhere yet)
  let DREDO: Body[] = [];          // draft changes ⌘Z took back (⇧⌘Z re-stages)
  let DROWS: Array<{ op: Body; html: string; plain: string; drop: Set<number>; deps: number[] }> = [];
  let DRAFT_IDS = new Set<string>();
  let APPLYING: number | null = null;  // history length when an Apply was sent; draft kept until the history grows
  let SENT: Set<Body> | null = null;   // the draft ops an in-flight / settling Apply carries — only these leave the draft
  const TAB_APPLIED: string[] = [];    // group op ids applied from THIS tab, oldest first (⌘Z on an empty draft)
  const TAB_UNDONE: string[] = [];     // of those, the ones this tab undid (⇧⌘Z)
  let DIALOG: HTMLElement | null = null;
  let VIEW: { idx: number; x: number; seq: number | null; t: number } | null = null;   // null = now
  let VIEW_ST: St | null = null;
  const VP = { tx: 40, ty: 40, s: 1 };
  let L: Layout | null = null;
  // What is on screen right now (leaving nodes included) — never where it is going; that is L.
  const CUR = new Map<string, Pose>();
  const els = new Map<string, HTMLElement & { _sig?: string }>();
  const leaving = new Map<string, HTMLElement & { _sig?: string }>();    // fading out; taken back if wanted again
  let ANIM: number | null = null;
  let PLAN: Plan | null = null;
  let CLOCK = 0, FRAME = 0;       // when PLAN began, and the frame last drawn
  let PACE = 1;                   // how fast PLAN runs: faster when the ones before it were cut short
  const WANTED = new Map<string, number>();                               // not on screen yet → since when it should be
  interface Edge { child: string; parent: string; col: string; ghost: boolean; o: number; on: boolean; seen: number; d?: string }
  const EDGES = new Map<string, Edge>();                                  // `child|parent` → the line, with its opacity now
  let CAM: { from: typeof VP; to: typeof VP; t0: number } | null = null;  // the viewport on its way, on a clock of its own
  let autoVP = true;              // the viewport is ours: nobody panned or zoomed since the last Fit
  let GHOSTS = new Map<string, { kind: 'merge' | 'end'; into?: string }>();
  let fitted = false;
  let destroyed = false;

  /** The current tree plus `extra` (the draft, or a prefix of it). */
  const replayWith = (extra: Body[]): ReplayState => nowState(extra);
  /** Carry requests of the forks in `extra` (a draft prefix). */
  const carryOf = (extra: Body[]): CarryRequest[] => extra.flatMap((o) => (o.kind === 'fork' ? DCARRY.get(o.node) ?? [] : []));
  /** event-intents.json as it will read once `extra`'s carry is written (virtual; never persisted here). */
  function assignWith(extra: Body[]): unknown {
    const reqs = carryOf(extra);
    if (!reqs.length) return data.assign;
    const r = carryItems(data.assign, reqs, BASE.alias);
    if (!r.ok) return data.assign;
    const a = data.assign as { entries?: Record<string, { c: number; v?: unknown }> };
    const entries = { ...(a && a.entries ? a.entries : {}) };
    for (const it of r.items) entries[it.key] = { c: (entries[it.key]?.c ?? 0) + 1, v: it.next };
    return { version: 1, entries, updatedAt: 0 };
  }
  const stWith = (extra: Body[]): St => toSt(replayWith(extra), { ...data, assign: assignWith(extra) });
  /** The parent's meetings, newest first; a ruled series is one entry ("Entire series"). */
  function carryCands(parent: string): CarryCand[] {
    const assign = assignWith(DRAFT), alias = LIVE.alias, by = new Map<string, CarryCand>();
    for (const e of data.events) {
      const a = resolveAssignment(assign, e.id, e.rec, alias);
      if (a.state !== 'filed' || !a.ids.includes(parent)) continue;
      const series = a.via === 'series' && !!e.rec;
      const key = series ? `s|${e.rec}` : `e|${e.id}`;
      const c = by.get(key);
      if (c) { c.n++; if (e.end > c.last) { c.last = e.end; c.title = e.title || c.title; } }
      else by.set(key, { key, series, n: 1, title: e.title || '(untitled)', last: e.end });
    }
    return [...by.values()].sort((x, y) => y.last - x.last || (x.key < y.key ? -1 : 1));
  }
  /** Draft change k and every later one that no longer applies once k is gone. */
  function dropSet(k: number): Set<number> {
    const drop = new Set([k]); const kept: Body[] = [];
    DRAFT.forEach((op, j) => {
      if (j === k) return;
      if (j > k && !opValid(stWith(kept), op)) { drop.add(j); return; }
      kept.push(op);
    });
    return drop;
  }
  const recompute = (): void => {
    BASE = toSt(nowState(), data);
    LIVE = DRAFT.length ? stWith(DRAFT) : BASE;
    DROWS = DRAFT.map((op, k) => {
      const d = opDesc(k ? stWith(DRAFT.slice(0, k)) : BASE, op);
      const nb = op.kind === 'fork' ? (DCARRY.get(op.node)?.length ?? 0) : 0;
      if (nb) { const sfx = ` · brings ${nb} meeting${nb === 1 ? '' : 's'}`; d.html += esc(sfx); d.plain += sfx; }
      return { op, ...d, drop: new Set<number>(), deps: [] };
    });
    DROWS.forEach((r, k) => { r.drop = dropSet(k); for (const j of r.drop) if (j !== k) DROWS[j].deps.push(k + 1); });
    DRAFT_IDS = new Set(DRAFT.flatMap(opTouches));
    if (SEL && !LIVE.nodes.get(SEL)) setSel(null);
  };
  const viewState = (): St => (VIEW && VIEW_ST ? VIEW_ST : LIVE);
  const isPast = (): boolean => !!VIEW;
  // User-driven selection changes go through here so the side panel follows.
  const setSel = (id: string | null): void => { if (SEL === id) return; SEL = id; host.onSelect?.(id); };
  const viewOp = (): IntentOp | null => (VIEW && VIEW.seq != null ? data.sorted[VIEW.seq] ?? null : null);
  /** The tree as it was after entry `idx` (walked back from now), with that moment's alias, assignments and meetings ended by `t`. */
  const stateAt = (idx: number, t = Infinity): St => {
    if (idx >= data.sorted.length - 1) return toSt(nowState(), data, t);
    const h = historyAt(data.intents, data.assign, data.entries, idx);
    return toSt(stateFromLww(h.intents), { ...data, assign: h.assign }, t);
  };

  // ── items + layout ─────────────────────────────────────────────────────
  function buildItems(st: St): Item[] {
    const items: Item[] = [{ id: ROOT, name: 'My intents', hub: true, lp: null, order: 0, n: 0, min: 0, w: 0, h: 0 }];
    GHOSTS = ghostOps();
    // Alias cycle (concurrent opposite merges): shown, marked, never hidden — they count as not merged.
    const cyc = new Set(aliasCycleIds(st.alias));
    for (const x of st.nodes.values()) {
      const arch = effArchived(st, x.id);
      if (arch && !SHOW_ARCH && !GHOSTS.has(x.id) && !cyc.has(x.id)) continue;
      let lp: string = x.parent || ROOT, order = x.order;
      const gx = GHOSTS.get(x.id);
      if (gx && gx.kind === 'merge' && gx.into) {          // the merged source sits right above its target
        const tgt = st.nodes.get(gx.into); lp = (tgt && tgt.parent) || ROOT; order = (tgt ? tgt.order : 0) - 0.5;
      }
      if (lp !== ROOT && !st.nodes.has(lp)) lp = ROOT;
      const parentHidden = lp !== ROOT && effArchived(st, lp) && !SHOW_ARCH && !GHOSTS.has(lp);
      if (parentHidden && !cyc.has(x.id)) continue;
      if (parentHidden) lp = ROOT;
      items.push({ id: x.id, name: x.name, lp, order, color: x.color, n: x.n, min: x.min, ghost: arch, mergedInto: x.mergedInto, ...(cyc.has(x.id) ? { cycle: true } : {}), w: 0, h: 0 });
    }
    if (PENDING && !isPast()) {
      items.push({ id: PENDING.id, name: '', lp: PENDING.parent || ROOT, order: Infinity, color: PENDING.color, n: 0, min: 0, pending: true, w: 0, h: 0 });
    }
    return items;
  }
  /** Merge / archive sources stay visible as ghosts while their change is pending. */
  function ghostOps(): Map<string, { kind: 'merge' | 'end'; into?: string }> {
    const out = new Map<string, { kind: 'merge' | 'end'; into?: string }>();
    for (const o of ghostSource()) { if (o.kind === 'merge') out.set(o.node, { kind: 'merge', into: o.into }); else if (o.kind === 'archive') out.set(o.node, { kind: 'end' }); }
    return out;
  }
  function ghostSource(): Body[] {
    if (!VIEW) return DRAFT;
    const v = viewOp();
    return v ? (v.kind === 'group' ? v.ops : [v]) : [];
  }
  const metaText = (it: Item): string => {
    if (it.cycle) return '⟲ merged into each other';
    if (it.ghost && it.mergedInto) return '→ merged';
    if (it.ghost) return 'archived';
    const h = Math.round(it.min / 60);
    return it.n ? (h >= 1 ? `${it.n} · ${h}h` : `${it.n}`) : '0';
  };
  /** After the name / after the numbers; empty with splitting off and in the past. */
  const splitMarks = (it: Item): [string, string] => {
    const s = data.split;
    if (!s || it.hub || it.ghost || isPast()) return ['', ''];
    const n = s.parts.get(it.id) ?? 0;
    return [
      s.formats.has(it.id) ? '<span class="fmt" title="A format, not a goal: notes from these meetings are split by intent">format</span>' : '',
      n ? `<span class="xc" title="${n} part${n === 1 ? '' : 's'} of format meetings’ notes filed here">¶${n}</span>` : '',
    ];
  };
  function fill(e: HTMLElement & { _sig?: string }, it: Item): void {
    const editing = !!EDIT && EDIT.id === it.id;
    const cls = ['nd'];
    if (it.hub) cls.push('hub');
    else {
      if (it.lp === ROOT) cls.push('root');
      if (it.ghost) cls.push('ghost');
      if (SEL === it.id && !isPast()) cls.push('sel');
      if (editing) cls.push('editing');
      if (QUERY && !it.name.toLowerCase().includes(QUERY)) cls.push('dim');
      for (const c of extraNodeClasses(it)) cls.push(c);
    }
    if (DRAG && DRAG.mode === 'node' && DRAG.started && DRAG.sub?.has(it.id)) cls.push('dragsrc');
    if (BUBBLE && BUBBLE.src === it.id) cls.push('dragsrc');
    if (BUBBLE && BUBBLE.dst === it.id) cls.push('mg-target');
    e.className = cls.join(' ');
    if (it.color) e.style.setProperty('--ic', it.color);
    const [fmt, parts] = splitMarks(it);
    const sig = it.hub ? 'hub' : (editing ? 'edit' : `${it.name}|${metaText(it)}${fmt}${parts}`);
    if (e._sig === sig) return;
    e._sig = sig;
    if (it.hub) e.innerHTML = '<span class="n">My intents</span>';
    else if (editing) {
      e.innerHTML = '<i class="sw"></i><input class="ed" spellcheck="false" maxlength="80">';
      const inp = e.querySelector('input') as HTMLInputElement & { _skipBlur?: boolean };
      inp.value = EDIT!.pending ? '' : it.name;
      inp.placeholder = EDIT!.pending ? (PENDING?.kind === 'fork' ? 'Name the fork…' : 'New intent…') : '';
      sizeInput(inp);
      inp.addEventListener('keydown', onEditKey);
      inp.addEventListener('input', () => { sizeInput(inp); render(false); });
      inp.addEventListener('blur', () => setTimeout(() => { if (EDIT && document.activeElement !== inp && !inp._skipBlur) commitEdit(); }, 0));
      inp.addEventListener('mousedown', (ev) => ev.stopPropagation());
    } else e.innerHTML = `<i class="sw"></i><span class="n">${esc(it.name)}</span>${fmt}<span class="mt">${esc(metaText(it))}</span>${parts}<i class="hd" title="Drag to empty space to fork"></i>`;
  }
  function extraNodeClasses(it: Item): string[] {
    const out: string[] = [];
    const v = viewOp();
    if (v && !it.ghost && (v.kind === 'merge' ? v.into === it.id : opTouches(v).includes(it.id))) out.push('hl');
    if (!isPast() && !it.pending && DRAFT_IDS.has(it.id)) out.push('drafted');
    if (it.cycle) out.push('cycle');
    return out;
  }
  const measureCtx = document.createElement('canvas').getContext('2d');
  function sizeInput(inp: HTMLInputElement): void {
    if (!measureCtx) return;
    measureCtx.font = getComputedStyle(inp).font;
    inp.style.width = Math.max(130, measureCtx.measureText(inp.value || inp.placeholder).width + 14) + 'px';
  }

  function doLayout(items: Item[]): Layout {
    const byId = new Map(items.map((i) => [i.id, i]));
    const kids = new Map<string, Item[]>();
    for (const it of items) { if (it.id === ROOT || it.lp == null) continue; if (!kids.has(it.lp)) kids.set(it.lp, []); kids.get(it.lp)!.push(it); }
    for (const a of kids.values()) a.sort((p, r) => p.order - r.order || (p.id < r.id ? -1 : 1));
    const colW: number[] = [];
    (function walk(id: string, d: number) { const it = byId.get(id)!; colW[d] = Math.max(colW[d] || 0, it.w); for (const k of kids.get(id) || []) walk(k.id, d + 1); })(ROOT, 0);
    const colX = [0]; for (let d = 1; d <= colW.length; d++) colX[d] = colX[d - 1] + (colW[d - 1] || 0) + GAP;
    const pos = new Map<string, Pos>(); let cur = 0;
    (function place(id: string, d: number) {
      const it = byId.get(id)!, ks = kids.get(id) || []; let y: number, top: number, bot: number;
      if (!ks.length) { const rh = it.pending ? PENDING_ROW : ROW; top = cur; bot = cur + rh; y = it.pending ? cur + ROW / 2 : cur + rh / 2; cur += rh; }
      else {
        ks.forEach((k, i) => { if (d === 0 && i > 0) cur += GROUP_GAP; place(k.id, d + 1); });
        const f = pos.get(ks[0].id)!, l = pos.get(ks[ks.length - 1].id)!; y = (f.y + l.y) / 2; top = f.top; bot = l.bot;
      }
      pos.set(id, { id, x: colX[d], y, w: it.w, h: it.h, d, top, bot, colR: colX[d] + colW[d], kids: ks.map((k) => k.id), parent: it.lp });
    })(ROOT, 0);
    // The root is the fixed point: whatever grows, it stays at 0.
    const y0 = pos.get(ROOT)!.y;
    for (const p of pos.values()) { p.y -= y0; p.top -= y0; p.bot -= y0; }
    // Drop zones. merge = node body. rebase = the node's "child lane": from
    // its right edge through the connector gap, a little into its children
    // column (24px with children, 150px — a whole slot — for a leaf). Lanes
    // never overlap one another or any other node's body by construction.
    const lanes = new Map<string, Rect>();
    for (const [id, p] of pos) {
      const it = byId.get(id)!; if (it.ghost || it.pending) continue;
      lanes.set(id, { x0: p.x + p.w + 2, x1: colX[p.d + 1] + (p.kids.some((k) => !byId.get(k)!.ghost) ? 24 : 150), y0: p.top, y1: p.bot });
    }
    // Sibling slots: the gap between two siblings' bodies (and just above
    // the first / below the last), across that column.
    const slots: Slot[] = [];
    for (const [pid, all] of kids) {
      const ks = all.filter((k) => !k.ghost && !k.pending);
      if (!ks.length) continue;
      for (let i = 0; i <= ks.length; i++) {
        const a = ks[i - 1], b = ks[i];
        const pa = a ? pos.get(a.id)! : null, pb = b ? pos.get(b.id)! : null;
        const ref = (pa || pb)!;
        const y0 = pa ? pa.y + pa.h / 2 + 1 : Math.max(pb!.top, pb!.y - pb!.h / 2 - 9);
        const y1 = pb ? pb.y - pb.h / 2 - 1 : Math.min(pa!.bot, pa!.y + pa!.h / 2 + 9);
        if (y1 - y0 < 4) continue;
        const order = a && b ? (a.order + b.order) / 2 : a ? a.order + 1 : b!.order - 1;
        slots.push({ parent: pid, before: a ? a.id : null, after: b ? b.id : null, order, x0: colX[ref.d], x1: colX[ref.d] + colW[ref.d], y0, y1 });
      }
    }
    return { pos, lanes, slots, colX, colW, byId };
  }

  function render(anim = true): void {
    if (destroyed) return;
    // Hidden (the tab kept mounted under an intent page / another view):
    // node sizes would measure 0 and the layout would collapse. Skip, and
    // lay out again when the map is shown (ResizeObserver below).
    if (root.offsetParent === null) { STALE = true; return; }
    STALE = false;
    const st = viewState();
    const items = buildItems(st);
    const keep = new Set<string>();
    for (const it of items) {
      let e = els.get(it.id);
      if (!e) {
        e = leaving.get(it.id); leaving.delete(it.id);       // still fading out: the same element comes back
        if (!e) { e = document.createElement('div'); e.dataset.id = it.id; world.appendChild(e); }
        els.set(it.id, e);
      }
      fill(e, it); keep.add(it.id);
    }
    for (const [id, e] of els) if (!keep.has(id)) { els.delete(id); leaving.set(id, e); e.classList.add('gone'); }
    for (const it of items) { const e = els.get(it.id)!; it.w = e.offsetWidth; it.h = e.offsetHeight; }
    const was = L;
    L = doLayout(items);
    moveTo(was, anim);
    cv.classList.toggle('past', isPast());
    renderHeader(); renderExtras(); placeForkbar();
    if (EDIT) {
      const inp = els.get(EDIT.id)?.querySelector('input');
      if (inp && document.activeElement !== inp) { inp.focus(); if (!EDIT.pending) inp.select(); }
    }
  }
  function renderExtras(): void { renderDraft(); renderTimeline(); }
  const gutters = (l: Layout | null): Gutter[] => (l ? l.colW.map((w, d) => ({ x0: l.colX[d] + w, x1: l.colX[d + 1] + (d === l.colW.length - 1 ? 300 : 0) })) : []);
  const sameTarget = (a: Layout, b: Layout): boolean => a.pos.size === b.pos.size && [...b.pos].every(([id, p]) => {
    const o = a.pos.get(id);
    return !!o && o.x === p.x && o.y === p.y && o.w === p.w && o.h === p.h && o.parent === p.parent;
  });
  /** From what is on screen to L (intentsMotion.ts); `was` is the layout it was heading for. */
  function moveTo(was: Layout | null, anim: boolean): void {
    if (!L) return;
    if (!anim) { settle(); return; }
    // Same tree at the same places (dragging the playhead between two entries): let it run on.
    if (was && sameTarget(was, L)) { if (!PLAN) settle(); return; }
    const actors: Actor[] = [];
    const began = ANIM ? FRAME : performance.now();
    // Scrubbing faster than a transition takes: the next one runs as much
    // faster as this one fell short, or the tree would never catch up.
    PACE = ANIM && PLAN ? Math.min(MAX_PACE, Math.max(1, PLAN.dur / Math.max(1, FRAME - CLOCK))) : 1;
    for (const [id, p] of L.pos) {
      const from = CUR.get(id) ?? null;
      if (from && from.o > SEEN) WANTED.delete(id); else if (!WANTED.has(id)) WANTED.set(id, began);
      actors.push({ id, from, to: { x: p.x, y: p.y, w: p.w, h: p.h }, waited: (began - (WANTED.get(id) ?? began)) * PACE });
    }
    for (const id of WANTED.keys()) if (!L.pos.has(id)) WANTED.delete(id);
    for (const id of leaving.keys()) { const c = CUR.get(id); if (c) actors.push({ id, from: c, to: null }); }
    PLAN = planMotion(actors, [...gutters(was), ...gutters(L)]);
    // Replacing a running one: count from the frame on screen, so that a
    // drag that replaces it on every mouse move still gets somewhere.
    if (ANIM) cancelAnimationFrame(ANIM); else FRAME = began;
    CLOCK = FRAME;
    draw(0, 0);
    ANIM = requestAnimationFrame(step);
  }
  function step(now: number): void {
    ANIM = null;
    if (!L || destroyed) return;
    // A frame's own time can lie before the call that asked for it.
    const at = Math.max(now, FRAME), dt = (at - FRAME) * PACE;
    FRAME = at;
    if (CAM) {
      const k = Math.min(1, (at - CAM.t0) / CAM_MS), u = 1 - (1 - k) * (1 - k), { from, to } = CAM;
      VP.tx = from.tx + (to.tx - from.tx) * u; VP.ty = from.ty + (to.ty - from.ty) * u; VP.s = from.s + (to.s - from.s) * u;
      if (k >= 1) CAM = null;
      applyVP();
    }
    if (PLAN) { const t = (at - CLOCK) * PACE; if (!draw(t, dt) && t >= PLAN.dur) settle(); }
    if (PLAN || CAM) ANIM = requestAnimationFrame(step);
  }
  /** Every node at its place, at once. The viewport, if on its way, goes on: it must not jump under the pointer. */
  function settle(): void {
    if (!L) return;
    if (ANIM && !CAM) { cancelAnimationFrame(ANIM); ANIM = null; }
    PLAN = null;
    for (const e of leaving.values()) e.remove();
    leaving.clear(); CUR.clear(); EDGES.clear(); WANTED.clear();
    for (const [id, p] of L.pos) CUR.set(id, { x: p.x, y: p.y, w: p.w, h: p.h, s: 1, o: 1 });
    draw(0, 0);
  }
  /** One frame, `t` ms (PLAN's own) into PLAN (none: at rest) and `dt` after the last. True while a line is still fading. */
  function draw(t: number, dt: number): boolean {
    if (!L) return false;
    if (PLAN) {
      for (const [id, e] of leaving) {
        const p = PLAN.at(id, t);
        if (p && p.o > SEEN) CUR.set(id, p); else { e.remove(); leaving.delete(id); CUR.delete(id); }
      }
      for (const id of L.pos.keys()) { const p = PLAN.at(id, t); if (p) CUR.set(id, p); }
    }
    for (const [id, p] of CUR) {
      const e = els.get(id) ?? leaving.get(id); if (!e) continue;
      e.style.left = p.x + 'px'; e.style.top = (p.y - p.h / 2) + 'px';
      e.style.transform = p.s === 1 ? '' : `scale(${p.s})`;
      // Only while it is ours: at rest the classes decide (dim, drag source…).
      e.classList.toggle('tw', p.o < 1); e.style.opacity = p.o < 1 ? String(p.o) : '';
    }
    return drawEdges(t, dt);
  }
  /**
   * A line that was there and whose ends both go straight stays attached;
   * any other one shows once both ends are all but there, and goes when
   * either leaves for elsewhere.
   */
  function drawEdges(t: number, dt: number): boolean {
    if (!L) return false;
    const plan = PLAN, want = new Set<string>();
    let fading = false, s = '';
    for (const [id, lp] of L.pos) {
      if (id === ROOT || !lp.parent) continue;
      const key = `${id}|${lp.parent}`, it = L.byId.get(id)!, pit = L.byId.get(lp.parent)!;
      const ghost = !!(it.ghost || it.pending || (DRAG && DRAG.mode === 'node' && DRAG.started && DRAG.sub?.has(id)) || (BUBBLE && BUBBLE.src === id));
      const col = (pit.hub ? 'var(--imap-edge-hub)' : pit.color) ?? '';
      const e = EDGES.get(key) ?? { child: id, parent: lp.parent, col, ghost, o: plan ? 0 : 1, on: !plan, seen: 0 };
      e.col = col; e.ghost = ghost; EDGES.set(key, e);
      const there = (n: string): boolean => { const c = CUR.get(n), p = L!.pos.get(n)!; return !plan || t >= plan.arrives(n) || (!!c && Math.hypot(c.x - p.x, c.y - p.y) < NEAR); };
      if ((e.on && (!plan || (plan.straight(id) && plan.straight(lp.parent)))) || (there(id) && there(lp.parent))) want.add(key);
    }
    for (const [key, e] of EDGES) {
      const on = want.has(key);
      if (e.on && !on) e.o = e.seen;             // fades from what was on screen, not from what it was due
      e.on = on;
      e.o = !plan ? (on ? 1 : 0) : Math.max(0, Math.min(1, e.o + (on ? dt / IN_MS : -dt / LINE_OUT_MS)));
      if (on ? e.o < 1 : e.o > 0) fading = true;
      const c = CUR.get(e.child), par = CUR.get(e.parent);
      if (!on && (e.o <= 0 || !e.d)) { EDGES.delete(key); continue; }
      // One on its way out fades where it was: drawn out after a node that leaves, it would sweep across the others.
      if (on && c && par) {
        // The bend starts at the right edge of the parent's column, wherever that is by now.
        const d = L.pos.get(e.parent)!, x1 = par.x + par.w * par.s, y1 = par.y;
        const xc = Math.max(x1, d.colR + par.x - d.x), x2 = c.x, y2 = c.y, dx = Math.max(18, (x2 - xc) * 0.55);
        e.d = `M${x1} ${y1} H${xc} C${xc + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`;
      }
      const o = on ? Math.min(e.o, c?.o ?? 0, par?.o ?? 0) : e.o; e.seen = o;
      if (o <= 0 || !e.d) continue;
      s += `<path d="${e.d}" fill="none" stroke="${e.ghost ? 'var(--imap-edge-ghost)' : e.col}" stroke-width="${e.ghost ? 1.3 : 1.8}" stroke-opacity="${(e.ghost ? 1 : 0.75) * o}"${e.ghost ? ' stroke-dasharray="5 4"' : ''}/>`;
    }
    let k = 0;
    for (const [gid, g] of GHOSTS) {                 // dashed merge arrow ghost → target, once both are in place
      if (g.kind !== 'merge' || !g.into || !CUR.get(gid) || !CUR.get(g.into) || !L.byId.get(gid)) continue;
      if (plan && (t < plan.arrives(gid) + IN_MS || t < plan.arrives(g.into))) continue;
      const a = CUR.get(gid)!, b = CUR.get(g.into)!, x = Math.min(a.x, b.x) + 30, col = L.byId.get(gid)!.color; k++;
      s += `<defs><marker id="imah${k}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="${col}"/></marker></defs>`;
      s += `<path d="M${x} ${a.y + a.h / 2} V${b.y - b.h / 2 - 3}" stroke="${col}" stroke-width="2" stroke-dasharray="5 4" fill="none" marker-end="url(#imah${k})"/>`;
    }
    edgesSvg.innerHTML = s;
    return fading;
  }

  // ── viewport ───────────────────────────────────────────────────────────
  function applyVP(): void {
    world.style.transform = `translate(${VP.tx}px,${VP.ty}px) scale(${VP.s})`;
    cv.style.backgroundPosition = `${VP.tx}px ${VP.ty}px`; cv.style.backgroundSize = `${22 * VP.s}px ${22 * VP.s}px`;
    zPct.textContent = Math.round(VP.s * 100) + '%';
  }
  /** The part of the canvas nothing lies over: clear of the Gestures box and the zoom buttons along the bottom. */
  function safeArea(): { x0: number; x1: number; y0: number; y1: number } | null {
    const W = cv.clientWidth, H = cv.clientHeight;
    return W && H ? { x0: 16, x1: W - 16, y0: 14, y1: H - 14 - legend.offsetHeight - 10 } : null;
  }
  function extent(): { x0: number; x1: number; y0: number; y1: number } | null {
    if (!L) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of L.pos.values()) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x + p.w); y0 = Math.min(y0, p.y - p.h / 2); y1 = Math.max(y1, p.y + p.h / 2); }
    return isFinite(x0) ? { x0, x1, y0, y1 } : null;
  }
  function fitVP(): typeof VP | null {
    const a = safeArea(), b = extent(); if (!a || !b) return null;
    const s = Math.max(0.4, Math.min(1, (cv.clientWidth - 120) / Math.max(1, b.x1 - b.x0), (a.y1 - a.y0) / Math.max(1, b.y1 - b.y0)));
    return { s, tx: 60 - b.x0 * s, ty: a.y0 + ((a.y1 - a.y0) - (b.y1 - b.y0) * s) / 2 - b.y0 * s };
  }
  function fit(): void {
    const v = fitVP(); if (!v) return;
    CAM = null; autoVP = true; Object.assign(VP, v); applyVP();
  }
  /** Bring the whole tree into view if part of it is not — else leave the viewport alone, and the root where it is. */
  function keepInView(anim: boolean): void {
    if (!autoVP || EDIT || DRAG || BUBBLE) return;
    const a = safeArea(), b = extent(), v = CAM ? CAM.to : VP; if (!a || !b) return;
    if (b.x0 * v.s + v.tx >= a.x0 - 1 && b.x1 * v.s + v.tx <= a.x1 + 1 && b.y0 * v.s + v.ty >= a.y0 - 1 && b.y1 * v.s + v.ty <= a.y1 + 1) return;
    const to = fitVP()!;
    if (!anim) { CAM = null; Object.assign(VP, to); applyVP(); return; }
    if (!ANIM) { FRAME = performance.now(); ANIM = requestAnimationFrame(step); }
    CAM = { from: { ...VP }, to, t0: FRAME };
  }
  /** The user moved the viewport: from now on it is theirs, until Fit. */
  const takeVP = (): void => { CAM = null; autoVP = false; };
  function zoomAt(f: number, sx: number, sy: number): void {
    takeVP();
    const ns = Math.max(0.35, Math.min(2.2, VP.s * f));
    VP.tx = sx - (sx - VP.tx) * ns / VP.s; VP.ty = sy - (sy - VP.ty) * ns / VP.s; VP.s = ns; applyVP();
  }
  const scrPt = (e: MouseEvent) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const toWorld = (p: { x: number; y: number }) => ({ x: (p.x - VP.tx) / VP.s, y: (p.y - VP.ty) / VP.s });
  const toScr = (x: number, y: number) => ({ x: x * VP.s + VP.tx, y: y * VP.s + VP.ty });
  const onWheel = (e: WheelEvent): void => {
    if ((e.target as Element).closest('.dpanel')) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) { const p = scrPt(e); zoomAt(Math.exp(-e.deltaY * 0.01), p.x, p.y); }
    else { takeVP(); VP.tx -= e.deltaX; VP.ty -= e.deltaY; applyVP(); }
  };
  cv.addEventListener('wheel', onWheel, { passive: false });
  q('.zoom').addEventListener('click', (e) => {
    const z = (e.target as HTMLElement).closest('button')?.dataset.z;
    const cx = cv.clientWidth / 2, cy = cv.clientHeight / 2;
    if (z === 'fit') fit(); else if (z === 'in') zoomAt(1.2, cx, cy); else if (z === 'out') zoomAt(1 / 1.2, cx, cy); else if (z === 'pct') zoomAt(1 / VP.s, cx, cy);
  });

  // ── hit testing ────────────────────────────────────────────────────────
  function subtree(id: string): Set<string> {
    const s = new Set([id]); const st = [id];
    while (st.length) { const p = L!.pos.get(st.pop()!); if (p) for (const k of p.kids) { s.add(k); st.push(k); } }
    return s;
  }
  const inR = (w: { x: number; y: number }, r: Rect, m = 0) => w.x >= r.x0 - m && w.x <= r.x1 + m && w.y >= r.y0 - m && w.y <= r.y1 + m;
  const bodyR = (p: Pos, inset: number): Rect => ({ x0: p.x + inset, x1: p.x + p.w - inset, y0: p.y - p.h / 2, y1: p.y + p.h / 2 });
  function hitTest(w: { x: number; y: number }, dragId: string): Cand {
    const ex = DRAG!.sub!;
    for (const [id, p] of L!.pos) {
      if (id === ROOT) continue; const it = L!.byId.get(id)!; if (it.ghost || it.pending) continue;
      if (inR(w, bodyR(p, 3))) return ex.has(id) ? { kind: 'none', self: true } : { kind: 'merge', id };
    }
    for (const [id, r] of L!.lanes) if (inR(w, r)) {
      if (ex.has(id)) return { kind: 'invalid', id };
      if (id === L!.pos.get(dragId)!.parent) return { kind: 'same', id };
      return { kind: 'rebase', id };
    }
    for (const s of L!.slots) if (inR(w, s)) {
      if (ex.has(s.parent)) return { kind: 'invalid', id: s.parent };
      if (s.before === dragId || s.after === dragId) return { kind: 'same', id: s.parent };
      return { kind: 'slot', id: s.parent, slot: s };
    }
    return { kind: 'none' };
  }
  function stillIn(c: Cand | undefined, w: { x: number; y: number }): boolean {
    if (!c || c.kind === 'none') return false;
    if (c.kind === 'merge') return inR(w, bodyR(L!.pos.get(c.id)!, 0), 3);
    if (c.kind === 'slot') return inR(w, c.slot, 3);
    const r = L!.lanes.get(c.id);
    return !!r && inR(w, r, 6);
  }
  const nm = (id: string | null | undefined): string => (id === ROOT || id == null ? 'My intents' : (L?.byId.get(id)?.name ?? id));
  const RO_MSG = 'Read-only while viewing the past — Back to now (N) to edit';

  // ── pointer handling ───────────────────────────────────────────────────
  const onDown = (e: MouseEvent): void => {
    if (e.button !== 0) return;
    const tgt = e.target as HTMLElement;
    if (tgt.closest('.zoom,.pop,.forkbar,.legend,.dpanel,.palette')) return;
    CAM = null;                                  // a hand on the canvas: it stands still from here
    if (DIALOG) closeDialog();
    if (PALETTE) closePalette();
    if (BUBBLE) { cancelMerge(); return; }
    const p = scrPt(e), nd = tgt.closest('.nd') as HTMLElement | null, hd = tgt.closest('.hd');
    if (EDIT) { const was = EDIT.id; commitEdit(); if (nd && nd.dataset.id === was) return; }
    root.focus({ preventScroll: true });
    if (nd && !nd.classList.contains('hub') && !nd.classList.contains('gone')) {
      const id = nd.dataset.id!;
      if (isPast()) { DRAG = { mode: 'ro', sp: p }; e.preventDefault(); return; }
      if (nd.classList.contains('ghost')) {          // archived (Show archived): select only, for Unarchive
        if (LIVE.nodes.get(id)?.archived) { setSel(id); render(false); }
        e.preventDefault(); return;
      }
      if (hd) { DRAG = { mode: 'fork', src: id, sp: p, started: false }; e.preventDefault(); return; }
      if (SEL !== id) { setSel(id); render(false); }
      DRAG = { mode: 'node', id, sp: p, started: false, sub: subtree(id) }; e.preventDefault(); return;
    }
    if (SEL) { setSel(null); render(false); }
    DRAG = { mode: 'pan', sp: p, tx0: VP.tx, ty0: VP.ty }; cv.classList.add('panning'); e.preventDefault();
  };
  const onMove = (e: MouseEvent): void => {
    if (!DRAG) return;
    const p = scrPt(e), dist = Math.hypot(p.x - DRAG.sp.x, p.y - DRAG.sp.y);
    if (DRAG.mode === 'pan') { if (dist > 0) takeVP(); VP.tx = DRAG.tx0! + p.x - DRAG.sp.x; VP.ty = DRAG.ty0! + p.y - DRAG.sp.y; applyVP(); return; }
    if (DRAG.mode === 'ro') { if (dist > 4) { toast(RO_MSG); DRAG = null; } return; }
    if (!DRAG.started) { if (dist < 4) return; DRAG.started = true; if (DRAG.mode === 'node') startNodeDrag(); else startFork(); }
    if (DRAG.mode === 'node') moveNodeDrag(p); else moveFork(p);
  };
  const onUp = (): void => {
    if (!DRAG) return;
    const d = DRAG; DRAG = null; cv.classList.remove('panning');
    if (d.mode === 'node' && d.started) endNodeDrag(d);
    else if (d.mode === 'fork' && d.started) endFork(d);
  };
  const onDbl = (e: MouseEvent): void => {
    const nd = (e.target as HTMLElement).closest('.nd') as HTMLElement | null;
    if (!nd || nd.classList.contains('hub') || nd.classList.contains('ghost')) return;
    if (isPast()) { toast(RO_MSG); return; }
    startRename(nd.dataset.id!);
  };
  cv.addEventListener('mousedown', onDown);
  cv.addEventListener('dblclick', onDbl);
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);

  // node drag
  let card: HTMLElement | null = null;
  function startNodeDrag(): void {
    const it = L!.byId.get(DRAG!.id!)!, desc = DRAG!.sub!.size - 1;
    card = document.createElement('div'); card.className = 'dragcard'; card.style.setProperty('--ic', it.color || '');
    card.innerHTML = `<i class="sw"></i><span class="n">${esc(it.name)}</span><span class="mt">${esc(metaText(it))}${desc ? ` · +${desc} below` : ''}</span>`;
    world.appendChild(card); DRAG!.cand = { kind: 'none' };
    render(false);
  }
  function moveNodeDrag(p: { x: number; y: number }): void {
    const d = DRAG!; const w = toWorld(p);
    d.w = w;
    card!.style.left = (w.x + 16 / VP.s) + 'px'; card!.style.top = (w.y - card!.offsetHeight / 2) + 'px';
    const raw = hitTest(w, d.id!); let c = d.cand!;
    if (!(raw.kind !== 'merge' && stillIn(c, w))) c = raw;      // hysteresis, but a body always wins
    const same = c.kind === d.cand!.kind && c.id === d.cand!.id && (c.kind !== 'slot' || (d.cand as { slot?: Slot }).slot === c.slot);
    if (!same) {
      d.cand = c; d.armed = false; clearTimeout(d.armT);
      if (c.kind === 'merge') {
        const tok = {}; d.tok = tok;
        d.armT = window.setTimeout(() => { if (DRAG && DRAG.tok === tok) { DRAG.armed = true; paintIndicators(); } }, MERGE_DWELL);
      }
    }
    paintIndicators(p);
  }
  let painted = '';
  function paintIndicators(p?: { x: number; y: number }): void {
    if (p && DRAG) DRAG.p = p;
    const c = DRAG && DRAG.cand ? DRAG.cand : null;
    const key = c ? `${c.kind}|${c.id}|${c.kind === 'slot' ? c.slot.order : ''}|${DRAG!.armed ? 1 : 0}` : '';
    if (key !== painted) {                          // only touch the DOM when the drop target changes
      painted = key;
      for (const e of els.values()) e.classList.remove('rb-target', 'mg-target');
      indR.style.display = 'none'; indS.style.display = 'none'; indM.style.display = 'none'; indM.classList.remove('armed', 'go');
      chip.className = 'chip';
      if (c && c.kind === 'rebase') {
        const r = L!.lanes.get(c.id)!;
        Object.assign(indR.style, { display: 'block', left: r.x0 + 'px', top: (r.y0 + 2) + 'px', width: (r.x1 - r.x0) + 'px', height: (r.y1 - r.y0 - 4) + 'px' });
        els.get(c.id)?.classList.add('rb-target');
        chip.textContent = `↳ Move under “${nm(c.id)}”`; chip.className = 'chip k-rebase';
      } else if (c && c.kind === 'slot') {
        const s = c.slot, y = (s.y0 + s.y1) / 2;
        Object.assign(indS.style, { display: 'block', left: s.x0 + 'px', top: (y - 1.5) + 'px', width: (s.x1 - s.x0) + 'px' });
        chip.textContent = s.before && s.after ? `↕ Place between “${nm(s.before)}” and “${nm(s.after)}”`
          : s.after ? `↕ Place first under “${nm(s.parent)}”` : `↕ Place last under “${nm(s.parent)}”`;
        chip.className = 'chip k-rebase';
      } else if (c && c.kind === 'merge') {
        const t = L!.pos.get(c.id)!;
        Object.assign(indM.style, { display: 'block', left: (t.x - 5) + 'px', top: (t.y - t.h / 2 - 5) + 'px', width: (t.w + 10) + 'px', height: (t.h + 10) + 'px' });
        indM.style.setProperty('--dwell', MERGE_DWELL + 'ms');
        els.get(c.id)?.classList.add('mg-target');
        if (DRAG!.armed) { indM.classList.add('armed', 'go'); chip.textContent = `⤵ Release to merge into “${nm(c.id)}”`; chip.className = 'chip k-merge armed'; }
        else { void indM.offsetWidth; indM.classList.add('go'); chip.textContent = `Hold to merge into “${nm(c.id)}”…`; chip.className = 'chip k-merge'; }
      } else if (c) {
        chip.textContent = c.kind === 'same' ? `Already under “${nm(c.id)}”` : c.kind === 'invalid' ? 'Can’t move into its own branch' : 'Release to cancel';
        chip.className = 'chip k-none';
      }
    }
    overlay.innerHTML = '';
    if (c && c.kind === 'rebase' && DRAG && DRAG.w) {
      const t = L!.pos.get(c.id)!, w = DRAG.w;
      const x1 = t.x + t.w, y1 = t.y, x2 = w.x + 16 / VP.s, y2 = w.y, dx = Math.max(20, (x2 - x1) * 0.5);
      overlay.innerHTML = `<path d="M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}" fill="none" stroke="var(--imap-rb)" stroke-width="2" stroke-dasharray="5 4"/>`;
    }
    if (c && DRAG && DRAG.p) { chip.style.left = (DRAG.p.x + 18) + 'px'; chip.style.top = (DRAG.p.y + 18) + 'px'; }
  }
  function clearDragUI(): void { if (card) { card.remove(); card = null; } const d = DRAG; DRAG = null; paintIndicators(); DRAG = d; }
  function endNodeDrag(d: Drag): void {
    DRAG = d; clearTimeout(d.armT); clearDragUI(); DRAG = null;
    const c = d.cand!, id = d.id!;
    if (c.kind === 'rebase') {
      stage({ kind: 'move', node: id, parent: c.id === ROOT ? null : c.id });
    } else if (c.kind === 'slot') {
      const s = c.slot, parent = s.parent === ROOT ? null : s.parent;
      const cur = LIVE.nodes.get(id);
      stage(cur && cur.parent === parent ? { kind: 'reorder', node: id, order: s.order } : { kind: 'move', node: id, parent, order: s.order });
    } else if (c.kind === 'merge' && d.armed) { render(false); openMerge(id, c.id); return; }
    else if (c.kind === 'merge') toast('Hold over a node for a moment to merge');
    render();
  }

  // fork drag
  function startFork(): void {
    card = document.createElement('div'); card.className = 'dragcard fork'; card.innerHTML = '<span class="n">New intent</span>';
    world.appendChild(card);
  }
  function moveFork(p: { x: number; y: number }): void {
    const d = DRAG!; const w = toWorld(p), s = L!.pos.get(d.src!)!;
    card!.style.left = w.x + 'px'; card!.style.top = (w.y - card!.offsetHeight / 2) + 'px';
    let over: string | null = null;
    for (const [id, r] of L!.pos) if (inR(w, bodyR(r, 0), 2)) { over = id; break; }
    d.over = over; d.w = w;
    const x1 = s.x + s.w, y1 = s.y, x2 = w.x, y2 = w.y, dx = Math.max(20, (x2 - x1) * 0.5);
    overlay.innerHTML = `<path d="M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}" fill="none" stroke="${over ? 'var(--imap-edge-ghost)' : 'var(--imap-ink)'}" stroke-width="1.8" stroke-dasharray="5 4"/>`;
    chip.textContent = over ? 'Drop on empty space to fork' : `Release to fork from “${nm(d.src)}”`;
    chip.className = 'chip ' + (over ? 'k-none' : 'k-fork');
    chip.style.left = (p.x + 18) + 'px'; chip.style.top = (p.y + 18) + 'px';
  }
  function endFork(d: Drag): void {
    if (card) { card.remove(); card = null; } overlay.innerHTML = ''; chip.className = 'chip';
    const s = L!.pos.get(d.src!)!;
    if (d.over || !d.w || Math.hypot(d.w.x - (s.x + s.w), d.w.y - s.y) < 30) { if (d.over) toast('Drop on empty space to fork'); return; }
    startPending('fork', d.src!);
  }

  // ── editing: rename / create / fork naming ─────────────────────────────
  function pickColor(parent: string | null): string {
    const st = LIVE, used = new Set([...st.nodes.values()].filter((x) => x.parent === parent && !x.archived).map((x) => x.color));
    if (parent) { const pc = st.nodes.get(parent)?.color; if (pc) used.add(pc); }
    return INTENT_COLORS.find((c) => !used.has(c)) || INTENT_COLORS[st.nodes.size % INTENT_COLORS.length];
  }
  function startPending(kind: 'fork' | 'create', parent: string | null): void {
    if (isPast()) { toast(RO_MSG); return; }
    if (EDIT) commitEdit();
    PENDING = { id: newIntentId(), kind, parent: parent || null, color: pickColor(parent || null), cands: kind === 'fork' && parent ? carryCands(parent) : [], bring: [] };
    EDIT = { id: PENDING.id, pending: true }; setSel(null);
    render();
  }
  function startRename(id: string): void { if (isPast()) return; if (EDIT) commitEdit(); EDIT = { id }; setSel(id); render(false); }
  function onEditKey(e: KeyboardEvent): void {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); commitEdit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
    else if (PENDING && PENDING.kind === 'fork' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); bring(e.key === 'ArrowUp' ? 1 : -1); }
  }
  function currentInput(): (HTMLInputElement & { _skipBlur?: boolean }) | null {
    return EDIT ? (els.get(EDIT.id)?.querySelector('input') ?? null) : null;
  }
  function commitEdit(): void {
    if (!EDIT) return;
    const inp = currentInput(); const v = cleanName(inp ? inp.value : '');
    const ed = EDIT, pd = PENDING; EDIT = null; PENDING = null;
    if (inp) inp._skipBlur = true;
    if (ed.pending && pd) {
      if (!v) { render(); return; }
      const now = Date.now();
      const spec = { node: pd.id, name: v, parent: pd.parent, color: pd.color, order: now, createdAt: now };
      if (pd.kind === 'fork' && pd.parent && pd.bring.length) DCARRY.set(pd.id, pd.bring.map((key) => ({ key, from: pd.parent!, to: pd.id })));
      stage(pd.kind === 'fork' ? { kind: 'fork', ...spec } : { kind: 'create', ...spec });
      setSel(pd.id); render(false); return;
    }
    const x = LIVE.nodes.get(ed.id);
    if (x && v && v !== x.name) stage({ kind: 'rename', node: ed.id, name: v });
    else render(false);
  }
  function cancelEdit(): void { const inp = currentInput(); if (inp) inp._skipBlur = true; EDIT = null; PENDING = null; render(); }
  const forkbar = document.createElement('div'); forkbar.className = 'forkbar'; world.appendChild(forkbar);
  forkbar.addEventListener('mousedown', (e) => {
    e.preventDefault(); e.stopPropagation();       // keep the name input focused
    const t = e.target as HTMLElement;
    const b = t.closest('button[data-d]') as HTMLElement | null;
    if (b) { bring(Number(b.dataset.d)); return; }
    const r = t.closest('[data-carry]') as HTMLElement | null;
    if (r && PENDING) {
      const k = r.dataset.carry!, on = PENDING.bring.includes(k);
      PENDING.bring = on ? PENDING.bring.filter((x) => x !== k) : PENDING.cands.filter((c) => c.key === k || PENDING!.bring.includes(c.key)).map((c) => c.key);
      placeForkbar();
    }
  });
  /** Stepper: bring the N newest of the parent's meetings (the list shows exactly which). */
  function bring(dv: number): void {
    if (!PENDING || PENDING.kind !== 'fork') return;
    const n = Math.max(0, Math.min(PENDING.cands.length, PENDING.bring.length + dv));
    PENDING.bring = PENDING.cands.slice(0, n).map((c) => c.key);
    placeForkbar();
  }
  function placeForkbar(): void {
    fillForkbar();
    if (forkbar.style.display === 'none' || !PENDING || !L) return;
    // Keep it inside the visible canvas: shift left / right, and flip above
    // the node when it would run off the bottom (the forkbar lives in the
    // panned + zoomed world, so screen overflow is divided by the scale).
    const p = L.pos.get(PENDING.id)!;
    forkbar.style.transform = '';
    const cr = cv.getBoundingClientRect(), fr = forkbar.getBoundingClientRect(), M = 8;
    const k = forkbar.offsetWidth ? fr.width / forkbar.offsetWidth : 1;
    let dx = 0, dy = 0;
    if (fr.right > cr.right - M) dx = cr.right - M - fr.right;
    if (fr.left + dx < cr.left + M) dx = cr.left + M - fr.left;
    if (fr.bottom > cr.bottom - M) {
      const up = -(fr.height + (p.h + 14) * k);
      dy = fr.top + up >= cr.top + M ? up : Math.max(cr.top + M - fr.top, cr.bottom - M - fr.bottom);
    }
    if (dx || dy) forkbar.style.transform = `translate(${dx / k}px, ${dy / k}px)`;
  }
  function fillForkbar(): void {
    if (!PENDING || !EDIT || isPast() || !L || !L.pos.get(PENDING.id)) { forkbar.style.display = 'none'; return; }
    const p = L.pos.get(PENDING.id)!; forkbar.style.display = 'flex';
    forkbar.style.left = p.x + 'px'; forkbar.style.top = (p.y + p.h / 2 + 7) + 'px';
    const head = `<span class="kbd">↵</span> create · <span class="kbd">esc</span> cancel`;
    if (PENDING.kind !== 'fork') { forkbar.classList.remove('has-carry'); forkbar.innerHTML = head; return; }
    const src = esc(nm(PENDING.parent)), cs = PENDING.cands, on = new Set(PENDING.bring);
    if (!cs.length) { forkbar.classList.remove('has-carry'); forkbar.innerHTML = `${head} · forks from ${src} · no meetings to bring`; return; }
    forkbar.classList.add('has-carry');
    const rows = cs.map((c) => `<div class="cr${on.has(c.key) ? ' on' : ''}${c.series ? ' series' : ''}" role="checkbox" aria-checked="${on.has(c.key)}" data-carry="${esc(c.key)}"><i class="cb"></i><span class="ct">${esc(c.title)}</span><span class="cm">${c.series ? `Entire series (${c.n} occurrence${c.n === 1 ? '' : 's'})` : fmtShort(c.last)}</span></div>`).join('');
    forkbar.innerHTML = `<div class="fr">${head} · bring <span class="st"><button data-d="-1">−</button><b>${on.size}</b><button data-d="1">+</button></span> of ${cs.length} meeting${cs.length === 1 ? '' : 's'} from ${src} <span class="kbd">↑↓</span></div><div class="carry">${rows}</div><div class="cn">Checked meetings move to the new intent on Apply · ⌘Z after Apply puts them back</div>`;
  }


  // ── merge confirmation bubble ──────────────────────────────────────────
  function openMerge(src: string, dst: string): void {
    const s = LIVE.nodes.get(src)!, kids = [...LIVE.nodes.values()].filter((x) => x.parent === src && !x.archived);
    const el = document.createElement('div'); el.className = 'pop';
    el.innerHTML = `<h5>Merge “${esc(s.name)}” into “${esc(nm(dst))}”?</h5><p>${s.n} filed meeting${s.n === 1 ? '' : 's'} move to ${esc(nm(dst))}.${kids.length ? ` Its ${kids.length} sub-intent${kids.length > 1 ? 's' : ''} move under ${esc(nm(dst))} too.` : ''} ${esc(s.name)} is archived and remembers where it went.</p><div class="row"><button class="btn" data-a="cancel">Cancel <span class="kbd">esc</span></button><button class="btn pri" data-a="ok">Merge <span class="kbd">↵</span></button></div>`;
    el.addEventListener('mousedown', (e) => { e.stopPropagation(); const b = (e.target as HTMLElement).closest('button'); if (!b) return; if (b.dataset.a === 'ok') confirmMerge(); else cancelMerge(); });
    cv.appendChild(el);
    BUBBLE = { src, dst, el }; render(false);
    const t = L!.pos.get(dst)!, a = toScr(t.x + t.w, t.y - t.h / 2);
    let left = a.x + 18, top = a.y - 14;
    if (left + 320 > cv.clientWidth) left = Math.max(8, toScr(t.x, 0).x - 330);
    top = Math.max(8, Math.min(cv.clientHeight - el.offsetHeight - 8, top));
    el.style.left = left + 'px'; el.style.top = top + 'px';
  }
  function closeBubble(): void { if (BUBBLE) BUBBLE.el.remove(); BUBBLE = null; }
  function cancelMerge(): void { closeBubble(); render(false); toast('Merge cancelled'); }
  function confirmMerge(): void {
    if (!BUBBLE) return;
    const { src, dst } = BUBBLE; closeBubble();
    const srcEl = els.get(src);
    if (srcEl) srcEl.classList.add('fading');
    setTimeout(() => {
      if (!stage({ kind: 'merge', node: src, into: dst })) return;
      const de = els.get(dst); if (de) { de.classList.remove('pulse'); void de.offsetWidth; de.classList.add('pulse'); }
    }, 280);
  }

  // ── colour palette ─────────────────────────────────────────────────────
  function openPalette(id: string, anchor: HTMLElement): void {
    closePalette();
    const x = LIVE.nodes.get(id); if (!x) return;
    const el = document.createElement('div'); el.className = 'palette';
    el.innerHTML = INTENT_COLORS.map((c) => `<button data-c="${c}" style="--ic:${c}" class="${c === x.color ? 'on' : ''}" title="${c}"></button>`).join('');
    el.addEventListener('mousedown', (e) => {
      e.stopPropagation(); e.preventDefault();
      const b = (e.target as HTMLElement).closest('button'); if (!b) return;
      closePalette();
      if (b.dataset.c && b.dataset.c !== x.color) stage({ kind: 'color', node: id, color: b.dataset.c });
    });
    root.appendChild(el);
    const r = anchor.getBoundingClientRect(), rr = root.getBoundingClientRect();
    el.style.left = Math.max(8, r.left - rr.left - 60) + 'px'; el.style.top = (r.bottom - rr.top + 6) + 'px';
    PALETTE = el;
  }
  function closePalette(): void { if (PALETTE) PALETTE.remove(); PALETTE = null; }

  // ── writing ────────────────────────────────────────────────────────────
  /** Every op applies, in order, on top of the current tree. */
  function allApply(list: Body[]): boolean {
    for (let k = 0; k < list.length; k++) if (!opValid(k ? stWith(list.slice(0, k)) : BASE, list[k])) return false;
    return true;
  }
  /**
   * Back-and-forth cancels: a rename / colour / move / reorder replaces an
   * earlier change of the same kind to the same node, and is dropped when it
   * leaves that field as it was last applied.
   */
  function normalize(list: Body[]): Body[] {
    const last = list[list.length - 1];
    if (!last || (last.kind !== 'rename' && last.kind !== 'color' && last.kind !== 'move' && last.kind !== 'reorder')) return list;
    const key = (o: Body) => ((o.kind === 'rename' || o.kind === 'color' || o.kind === 'move' || o.kind === 'reorder') ? `${o.kind}|${o.node}` : '');
    const k = key(last);
    const out = list.slice(0, -1).filter((o) => key(o) !== k);
    const b = BASE.nodes.get(last.node);
    const noop = !!b && (
      last.kind === 'rename' ? last.name === b.name
        : last.kind === 'color' ? last.color === b.color
          : last.kind === 'move' ? last.parent === b.parent && (last.order === undefined || last.order === b.order)
            : last.order === b.order);
    if (!noop) out.push(last);
    return out.length === list.length && !noop ? list : (allApply(out) ? out : list);
  }
  /** Every edit goes here: it joins the draft, nothing is written. */
  function stage(op: Body): boolean {
    if (!opValid(LIVE, op)) { toast('That change no longer applies'); render(); return false; }
    const d = opDesc(LIVE, op).plain;
    const before = DRAFT.length;
    // While an Apply is in flight the sent ops are frozen: new edits are
    // appended as they are (no cancelling against what is being sent) and
    // stay in the draft when the Apply settles.
    DRAFT = SENT ? [...DRAFT, op] : normalize([...DRAFT, op]); DREDO = [];
    recompute(); render();
    toast(DRAFT.length < before + 1 && DRAFT.length <= before ? `${d} · cancels an earlier pending change` : `${d} · pending — Apply to keep`);
    return true;
  }
  function applyDraft(): void {
    if (EDIT) commitEdit(); if (BUBBLE) closeBubble();
    if (isPast() || !DRAFT.length || APPLYING !== null || SENT) return;
    const sent = DRAFT.slice(), n = sent.length, len = data.sorted.length;
    const carry = carryOf(sent), nb = carry.length;
    SENT = new Set(sent);
    let unrecorded = false;
    const okMsg = `Applied ${n} change${n === 1 ? '' : 's'}${nb ? ` · moved ${nb} meeting${nb === 1 ? '' : 's'}` : ''} · one step in History`;
    void send(() => host.applyGroup(sent, nb ? carry : undefined), (r) => (r.unrecorded ? UNRECORDED_MSG : okMsg), (r) => {
      if (r.unrecorded) unrecorded = true;
      if (r.id) { TAB_APPLIED.push(r.id); TAB_UNDONE.length = 0; }
    }).then((ok) => {
      if (destroyed) return;
      // No history entry was written: the history will never grow, so finish now instead of staying at "Applying…".
      if (ok && unrecorded) { APPLYING = -1; settleApply(); return; }
      if (ok) { APPLYING = len; settleApply(); } else { SENT = null; render(); }
    });
  }
  /** The sent ops leave the draft once the history has the Apply (no flash of the old tree); edits staged meanwhile stay. */
  function settleApply(): void {
    if (APPLYING === null || data.sorted.length <= APPLYING) return;
    const sent = SENT ?? new Set<Body>();
    for (const op of sent) if (op.kind === 'fork') DCARRY.delete(op.node);
    APPLYING = null; SENT = null; DRAFT = DRAFT.filter((op) => !sent.has(op)); DREDO = []; recompute(); render(false);
  }
  function discardDraft(): void {
    if (EDIT) cancelEdit(); if (BUBBLE) closeBubble();
    if (isPast() || !DRAFT.length) return;
    const n = DRAFT.length;
    openDialog(`Discard ${n} pending change${n === 1 ? '' : 's'}?`, 'The canvas goes back to the last applied state. This can’t be undone.', 'Discard', () => {
      DRAFT = []; DREDO = []; DCARRY.clear(); recompute(); render();
      toast(`Discarded ${n} pending change${n === 1 ? '' : 's'} · back to the last applied state`);
    });
  }
  function removeDraft(k: number): void {
    if (isPast() || !DROWS[k]) return;
    const drop = DROWS[k].drop, d = DROWS[k].plain, extra = drop.size - 1;
    DRAFT = DRAFT.filter((_, i) => !drop.has(i)); DREDO = []; recompute(); render();
    toast(`Removed: ${d}${extra ? ` · plus ${extra} later change${extra > 1 ? 's' : ''} that depended on it` : ''}`);
  }
  function openDialog(title: string, body: string, okLabel: string, onOk: () => void): void {
    closeDialog();
    const el = document.createElement('div'); el.className = 'pop dialog';
    el.innerHTML = `<h5>${esc(title)}</h5><p>${esc(body)}</p><div class="row"><button class="btn" data-a="cancel">Cancel <span class="kbd">esc</span></button><button class="btn pri" data-a="ok">${esc(okLabel)} <span class="kbd">↵</span></button></div>`;
    (el as HTMLElement & { _ok?: () => void })._ok = onOk;
    el.addEventListener('mousedown', (e) => { e.stopPropagation(); const b = (e.target as HTMLElement).closest('button'); if (!b) return; if (b.dataset.a === 'ok') confirmDialog(); else closeDialog(); });
    cv.appendChild(el);
    el.style.left = Math.max(8, (cv.clientWidth - el.offsetWidth) / 2) + 'px'; el.style.top = '60px';
    DIALOG = el; root.focus({ preventScroll: true });
  }
  function confirmDialog(): void { const el = DIALOG as (HTMLElement & { _ok?: () => void }) | null; closeDialog(); el?._ok?.(); }
  function closeDialog(): void { if (DIALOG) DIALOG.remove(); DIALOG = null; }
  async function send(fn: () => Promise<Result>, okMsg: string | ((r: Extract<Result, { ok: true }>) => string), onOk?: (r: Extract<Result, { ok: true }>) => void): Promise<boolean> {
    if (BUSY) return false;
    BUSY = true;
    try {
      const r = await fn();
      if (!r.ok) { toast(r.error); render(); return false; }
      onOk?.(r);
      const m = typeof okMsg === 'function' ? okMsg(r) : okMsg;
      toast(r.notice ? `${m} · ${r.notice}` : m);
      return true;
    } finally { BUSY = false; }
  }
  function undo(): void {
    if (isPast()) { toast(RO_MSG); return; }
    if (APPLYING !== null) return;
    if (DRAFT.length) {                       // a draft exists → take back its last change
      const d = DROWS[DROWS.length - 1].plain; DREDO.push(DRAFT.pop()!); recompute(); render();
      toast(`Undid pending change: ${d}`); return;
    }
    // Empty draft: only a step THIS tab applied, newest first, and only while
    // it is still in effect — never another Mac's or Settings' edit.
    const reverted = undone();
    const target = [...TAB_APPLIED].reverse().find((id) => data.sorted.some((o) => o.id === id) && !reverted.has(id));
    if (!target) { toast(TAB_APPLIED.length ? 'Nothing left to undo from this tab (earlier steps were undone elsewhere)' : 'Nothing to undo · ⌘Z here undoes steps applied from this tab'); return; }
    void send(() => host.undo(target), 'Undid the last applied step', () => { TAB_UNDONE.push(target); });
  }
  function redo(): void {
    if (isPast()) { toast(RO_MSG); return; }
    if (APPLYING !== null) return;
    if (DREDO.length) {
      const op = DREDO[DREDO.length - 1];
      if (!opValid(LIVE, op)) { DREDO = []; toast('That change no longer applies'); return; }
      DREDO.pop(); const d = opDesc(LIVE, op).plain; DRAFT = [...DRAFT, op]; recompute(); render();
      toast(`Redid pending change: ${d}`); return;
    }
    if (DRAFT.length) { toast('Nothing to redo'); return; }
    if (!TAB_UNDONE.length || !data.canRedo) { toast('Nothing to redo'); return; }
    void send(host.redo, 'Redid the last undone step', () => { TAB_UNDONE.pop(); });
  }
  function archive(id: string | null): void {
    if (isPast() || !id) return;
    if (!LIVE.nodes.get(id)) return;
    stage({ kind: 'archive', node: id });
    setSel(null); render(false);
  }
  /** One click: clear mergedInto (and unarchive) on every alias-cycle node, as one Apply. */
  function resolveCycles(): void {
    if (isPast() || APPLYING !== null || SENT) return;
    const ops = cycleResolveBodies(data.intents);
    if (!ops.length) return;
    void send(() => host.applyGroup(ops), `Resolved: ${ops.length} intents unmerged · one step in History`, (r) => {
      if (r.id) { TAB_APPLIED.push(r.id); TAB_UNDONE.length = 0; }
    });
  }
  function unarchive(id: string | null): void {
    if (isPast() || !id) return;
    stage({ kind: 'unarchive', node: id });
  }

  // ── pending-changes panel ──────────────────────────────────────────────
  const dpanel = document.createElement('div'); dpanel.className = 'dpanel'; cv.appendChild(dpanel);
  function renderDraft(): void {
    const on = !isPast() && DRAFT.length > 0 && APPLYING === null;
    dpanel.classList.toggle('on', on);
    if (!on) { dpanel.innerHTML = ''; return; }
    const rows = DROWS.map((r, k) => {
      const also = r.drop.size - 1;
      const tip = also ? `Remove — also removes ${also} later change${also > 1 ? 's' : ''} that depend${also > 1 ? '' : 's'} on it` : 'Remove this change';
      const dep = r.deps.length ? `<span class="dd" title="Goes away if #${r.deps.join(' or #')} is removed">needs #${r.deps.join(', #')}</span>` : '<span></span>';
      return `<li data-k="${k}"><span class="dn">${k + 1}</span><span class="dt">${r.html}</span>${dep}<button class="dx" data-k="${k}" title="${tip}" aria-label="${tip}">×</button></li>`;
    }).join('');
    dpanel.innerHTML = `<div class="dh"><i></i><b>Pending changes</b><span class="dc">${DRAFT.length}</span><span class="dm">not applied yet</span></div><ol>${rows}</ol><div class="df">Apply to keep them as one step · Discard drops all · ⌘Z undoes the last</div>`;
  }
  function paintDraftHover(k: number | null, onX: boolean): void {
    dpanel.querySelectorAll('li').forEach((li) => li.classList.toggle('doomed', onX && k != null && !!DROWS[k] && DROWS[k].drop.has(Number((li as HTMLElement).dataset.k))));
    for (const e of els.values()) e.classList.remove('hl');
    if (k != null && DROWS[k]) for (const id of opTouches(DROWS[k].op)) els.get(id)?.classList.add('hl');
  }
  dpanel.addEventListener('mouseover', (e) => { const li = (e.target as HTMLElement).closest('li') as HTMLElement | null; paintDraftHover(li ? Number(li.dataset.k) : null, !!(e.target as HTMLElement).closest('.dx')); });
  dpanel.addEventListener('mouseleave', () => paintDraftHover(null, false));
  dpanel.addEventListener('click', (e) => { const x = (e.target as HTMLElement).closest('.dx') as HTMLElement | null; if (x) removeDraft(Number(x.dataset.k)); });

  // ── header ─────────────────────────────────────────────────────────────
  function renderHeader(): void {
    if (VIEW) {
      const op = viewOp(), d = op && VIEW.seq != null ? describe(op, VIEW.seq) : null;
      const t = op ? op.t : VIEW.t;
      const dn = DRAFT.length ? `<span class="m dnote">${DRAFT.length} pending change${DRAFT.length === 1 ? '' : 's'} kept · hidden while viewing the past</span>` : '';
      sh.innerHTML = `<h2>Intents</h2><span class="ro"><i></i>Viewing ${fmtDate(t)} · read-only</span>${d ? `<span class="cap">${d.title}${d.sub ? ' · ' + d.sub : ''}</span>` : ''}${dn}<div class="sp"></div>
        <button class="btn ${SHOW_ARCH ? 'on' : ''}" data-b="arch">Show archived</button><button class="btn pri" data-b="now">Back to now <span class="kbd">N</span></button>`;
      return;
    }
    const st = LIVE, all = [...st.nodes.values()], act = all.filter((x) => !effArchived(st, x.id)).length;
    const sel = SEL ? LIVE.nodes.get(SEL) : undefined;
    const selLive = !!sel && !effArchived(LIVE, sel.id);
    const selArch = !!sel && sel.archived;
    const cyc = aliasCycleIds(st.alias);
    const dn = DRAFT.length;
    const qFocused = document.activeElement?.classList.contains('q');
    const pos = qFocused ? (document.activeElement as HTMLInputElement).selectionStart : null;
    const cycBar = cyc.length ? `<span class="cyc" title="Two Macs merged these into each other at the same time; until resolved they count as not merged"><i></i>${cyc.length} intents merged into each other <button class="btn" data-b="resolve">Resolve</button></span>` : '';
    sh.innerHTML = `<h2>Intents</h2><span class="m">${act} active · ${all.length - act} archived</span>${cycBar}<div class="sp"></div>
      <input class="q" placeholder="Find intent…" value="${esc(QUERY)}">
      ${selLive ? '<button class="btn" data-b="color">Color</button><button class="btn" data-b="archive">Archive <span class="kbd">⌫</span></button>' : ''}
      ${selArch ? '<button class="btn" data-b="unarchive">Unarchive</button>' : ''}
      <button class="btn" data-b="undo" ${DRAFT.length || data.canUndo ? '' : 'disabled'} title="Undo (⌘Z) · Redo (⇧⌘Z)">Undo <span class="kbd">⌘Z</span></button>
      <button class="btn" data-b="discard" ${dn ? '' : 'disabled'} title="Drop all pending changes">Discard</button><button class="btn apply" data-b="apply" ${dn && APPLYING === null && !SENT ? '' : 'disabled'} title="Apply all pending changes as one step">Apply${dn ? ` · ${dn}` : ''}</button>
      <button class="btn ${SHOW_ARCH ? 'on' : ''}" data-b="arch">Show archived</button><button class="btn pri" data-b="new">+ Intent</button>`;
    wireHeader();
    if (qFocused) { const nq = sh.querySelector('.q') as HTMLInputElement; nq.focus(); nq.setSelectionRange(pos, pos); }
  }
  function wireHeader(): void {
    const qi = sh.querySelector('.q') as HTMLInputElement | null;
    if (qi) {
      qi.oninput = () => { QUERY = qi.value.trim().toLowerCase(); render(false); };
      qi.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Escape') { QUERY = ''; qi.value = ''; render(false); qi.blur(); root.focus(); } };
    }
  }
  sh.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
    if (!b || b.disabled) return;
    headerAction(b.dataset.b || '', b);
  });
  function headerAction(a: string, b: HTMLElement): void {
    switch (a) {
      case 'new': startPending('create', null); break;
      case 'undo': undo(); break;
      case 'apply': applyDraft(); break;
      case 'now': backToNow(); break;
      case 'discard': discardDraft(); break;
      case 'archive': archive(SEL); break;
      case 'unarchive': unarchive(SEL); break;
      case 'resolve': resolveCycles(); break;
      case 'color': if (SEL) openPalette(SEL, b); break;
      case 'arch': SHOW_ARCH = !SHOW_ARCH; if (!SHOW_ARCH && SEL && effArchived(LIVE, SEL)) setSel(null); render(); break;
    }
  }

  // ── describing ops (tooltips / captions) ───────────────────────────────
  function describe(op: IntentOp, i: number): { title: string; sub: string; plain: string; lines?: string[] } {
    const b = stateAt(i - 1), a = stateAt(i);
    const nb = (id: string | null) => esc(nameIn(b, id));
    switch (op.kind) {
      case 'fork': return { title: `<b>${esc(op.name)}</b> forked`, sub: `from ${nb(op.parent)}`, plain: `“${op.name}” forked` };
      case 'create': return { title: `<b>${esc(op.name)}</b> created`, sub: op.parent ? `under ${nb(op.parent)}` : 'top level', plain: `Created “${op.name}”` };
      case 'merge': return { title: `<b>${nb(op.node)}</b> merged`, sub: `into ${nb(op.into)}`, plain: `“${nameIn(b, op.node)}” merged into “${nameIn(b, op.into)}”` };
      case 'move': return { title: `<b>${nb(op.node)}</b> rebased`, sub: `${nb(b.nodes.get(op.node)?.parent ?? null)} → ${esc(nameIn(a, op.parent))}`, plain: `“${nameIn(b, op.node)}” moved` };
      case 'archive': return { title: `<b>${nb(op.node)}</b> ended`, sub: 'archived', plain: `“${nameIn(b, op.node)}” archived` };
      case 'rename': return { title: `<b>${esc(op.name)}</b> renamed`, sub: `was “${nb(op.node)}”`, plain: `“${nameIn(b, op.node)}” renamed to “${op.name}”` };
      case 'group': {
        const lines = op.ops.map((o, k) => {
          const st = k ? (() => { const h = historyAt(data.intents, data.assign, data.entries, i - 1); const r = stateFromLww(h.intents); applyBodies(r, op.ops.slice(0, k), op.t); return toSt(r, { ...data, assign: h.assign }); })() : b;
          return opDesc(st, o).plain;
        });
        const n = lines.length, sfx = n === 1 ? '' : 's';
        return { title: `<b>Applied ${n} change${sfx}</b>`, sub: esc(lines.slice(0, 2).join(' · ')) + (n > 2 ? ` · +${n - 2} more` : ''), plain: `Applied ${n} change${sfx}`, lines };
      }
    }
    return { title: esc(op.kind), sub: '', plain: op.kind };
  }

  // ── timeline ───────────────────────────────────────────────────────────
  const sc = q('.sc'), tlSvg = q<SVGSVGElement>('.tl'), sch = q('.sch'), tip = q('.tip2');
  const AX = 46, HB = 96, TR = 122;
  const GLYPH: Record<string, (x: number, c: string, op: IntentOp) => string> = {
    fork: (x, c) => `<path d="M${x - 4} ${TR + 8}V${TR - 8}M${x - 4} ${TR}C${x - 4} ${TR - 4} ${x + 4} ${TR - 3} ${x + 4} ${TR - 8}" stroke="${c}" stroke-width="2" fill="none"/>`,
    merge: (x, c) => `<path d="M${x + 4} ${TR + 8}V${TR - 8}M${x + 4} ${TR}C${x + 4} ${TR + 4} ${x - 4} ${TR + 3} ${x - 4} ${TR + 8}" stroke="${c}" stroke-width="2" fill="none"/>`,
    rebase: (x, c) => `<rect x="${x - 4.5}" y="${TR - 4.5}" width="9" height="9" transform="rotate(45 ${x} ${TR})" fill="var(--imap-panel)" stroke="${c}" stroke-width="2"/>`,
    end: (x, c) => `<path d="M${x} ${TR - 8}V${TR + 8}" stroke="${c}" stroke-width="2.4"/>`,
    new: (x, c) => `<circle cx="${x}" cy="${TR}" r="4.5" fill="var(--imap-panel)" stroke="${c}" stroke-width="2"/>`,
    rename: (x, c) => `<text x="${x}" y="${TR + 3.5}" font-size="10" font-weight="700" text-anchor="middle" fill="${c}">Aa</text>`,
    group: (x, c, op) => { const n = op.kind === 'group' ? op.ops.length : 0; return `<circle cx="${x}" cy="${TR}" r="7" fill="${c}"/><text x="${x}" y="${TR + 3.5}" font-size="${n > 9 ? 8 : 10}" font-weight="700" text-anchor="middle" fill="var(--imap-panel)">${n}</text>`; },
  };
  const opColor = (op: IntentOp): string => {
    if (op.kind === 'group') return 'var(--ink-soft)';
    const id = 'node' in op ? (op as { node: string }).node : null;
    return (id && BASE.nodes.get(id)?.color) || ('color' in op ? (op as { color: string }).color : '') || 'var(--ink-soft)';
  };
  let TL: { X: (t: number) => number; Xinv: (x: number) => number; nowX: number; X1m: number; todayStart: number; t0: number;
    markers: Array<{ seq: number; kind: string; x: number; op: IntentOp }> } | null = null;
  function renderTimeline(): void {
    const ops = data.sorted, W = sc.clientWidth;
    if (!W) return;
    tlSvg.setAttribute('width', String(W));
    const now = Math.max(Date.now(), ops.length ? ops[ops.length - 1].t : 0);
    const d0 = new Date(Math.min(ops.length ? ops[0].t : now, now - 30 * DAY)); d0.setHours(0, 0, 0, 0); d0.setDate(1);
    const D0 = d0.getTime();
    const td = new Date(now); td.setHours(0, 0, 0, 0); const todayStart = Math.max(td.getTime(), D0 + DAY);
    const todayOps = ops.filter((o) => MARK[o.kind] && o.t >= todayStart);
    const X0 = 40, X1 = W - 56, TW = Math.min((X1 - X0) * 0.4, Math.max(64, todayOps.length * 22 + 26)), X1m = X1 - TW;
    const X = (t: number) => (t < todayStart ? X0 + (t - D0) / (todayStart - D0) * (X1m - X0) : X1m + 6 + (t - todayStart) / Math.max(1, now - todayStart) * (TW - 12));
    const Xinv = (x: number) => D0 + (x - X0) / (X1m - X0) * (todayStart - D0);
    const nowX = X1;
    let s = `<rect x="${X1m}" y="${AX + 6}" width="${TW}" height="${TR + 30 - AX - 6}" fill="var(--imap-mg)" fill-opacity=".04"/><line x1="${X1m}" x2="${X1m}" y1="${AX + 6}" y2="${TR + 30}" stroke="var(--imap-line)"/><text x="${X1m + 5}" y="${AX + 2}" font-size="11" fill="var(--ink-mute)">Today${todayOps.length ? ' · ' + todayOps.length : ''}</text>`;
    s += `<line x1="${X0}" x2="${X1 + 30}" y1="${TR}" y2="${TR}" stroke="var(--imap-line)" stroke-width="2"/>`;
    for (let d = new Date(D0); d.getTime() < todayStart - 10 * DAY; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
      const x = X(d.getTime());
      s += `<line x1="${x}" x2="${x}" y1="${AX + 6}" y2="${TR + 30}" stroke="var(--imap-line2)"/><text x="${x + 5}" y="${AX + 2}" font-size="11" fill="var(--ink-mute)">${d.toLocaleDateString('en-US', { month: 'short' })}</text>`;
    }
    // weekly filed meetings (weeks start Sunday), from the loaded events
    const wk = new Map<number, number>(); let mx = 1;
    for (const e of data.events) {
      if (e.end > now || e.start < D0) continue;
      if (resolveAssignment(data.assign, e.id, e.rec, BASE.alias).state !== 'filed') continue;
      const w = new Date(e.start); w.setHours(0, 0, 0, 0); w.setDate(w.getDate() - w.getDay());
      const k = w.getTime(), v = (wk.get(k) || 0) + 1; wk.set(k, v); mx = Math.max(mx, v);
    }
    for (const [k, v] of wk) {
      const h = 6 + v / mx * 28, bx = X(Math.max(D0, k)) + 3, bw = Math.min(X(k + 7 * DAY) - X(Math.max(D0, k)) - 6, X1m - 3 - bx);
      if (bw > 2) s += `<rect class="wkbar" x="${bx}" y="${HB - h}" width="${bw}" height="${h}" rx="2" fill="var(--imap-line)"/>`;
    }
    const ms: Array<{ seq: number; kind: string; x: number; op: IntentOp }> = [];
    ops.forEach((o, i) => { if (MARK[o.kind]) ms.push({ seq: i, kind: MARK[o.kind], x: X(o.t), op: o }); });
    const tms = ms.filter((m) => m.op.t >= todayStart);           // today: one slot each, newest at Now
    tms.forEach((m, k) => (m.x = X1 - 14 - (tms.length - 1 - k) * 22));
    const old = ms.filter((m) => m.op.t < todayStart); let prev = X1m - 4;
    for (let k = old.length - 1; k >= 0; k--) { old[k].x = Math.min(old[k].x, prev - 21); prev = old[k].x; }
    const reverted = undone();
    const playX = VIEW ? VIEW.x : nowX;
    if (VIEW) s += `<rect x="${playX}" y="${AX + 6}" width="${Math.max(0, nowX - playX)}" height="${TR + 30 - AX - 6}" fill="var(--imap-ink)" fill-opacity=".04"/>`;
    s += `<line x1="${nowX}" x2="${nowX}" y1="${AX + 8}" y2="${TR + 18}" stroke="var(--imap-mg)" stroke-width="1.2"/><text x="${nowX + 6}" y="${AX + 2}" font-size="10.5" fill="var(--imap-mg)" font-weight="600">Now</text>`;
    if (ops.length) s += `<path d="M${X(ops[0].t)} ${TR - 6}V${TR + 6}" stroke="var(--ink-faint)" stroke-width="2"/>`;
    for (const m of ms) {
      const sel = VIEW && VIEW.seq === m.seq, rvd = reverted.has(m.op.id);
      s += `<g class="mk" data-seq="${m.seq}" data-kind="${m.kind}" opacity="${rvd ? 0.3 : 1}"><rect x="${m.x - 10}" y="${TR - 13}" width="20" height="26" rx="5" fill="var(--imap-panel)" ${sel ? 'stroke="var(--imap-ink)" stroke-width="1.4"' : rvd ? 'stroke="var(--ink-faint)" stroke-dasharray="2 2"' : ''}/>${GLYPH[m.kind](m.x, opColor(m.op), m.op)}</g>`;
    }
    if (VIEW) {
      const label = fmtShort(viewOp() ? viewOp()!.t : VIEW.t);
      s += `<g class="head"><line x1="${playX}" x2="${playX}" y1="${AX + 8}" y2="${TR + 32}" stroke="var(--imap-ink)" stroke-width="1.6"/><g class="ph" style="cursor:ew-resize"><rect x="${playX - 26}" y="${TR + 30}" width="52" height="20" rx="10" fill="var(--imap-ink)"/><text x="${playX}" y="${TR + 44}" font-size="11" fill="var(--imap-on-ink)" text-anchor="middle" font-weight="600">${label}</text></g></g>`;
    } else {
      s += `<g class="ph" style="cursor:ew-resize"><rect x="${nowX - 22}" y="${TR + 30}" width="44" height="20" rx="10" fill="var(--imap-node)" stroke="var(--imap-mg)"/><text x="${nowX}" y="${TR + 44}" font-size="11" fill="var(--imap-mg)" text-anchor="middle" font-weight="600">◂ Now</text></g>`;
    }
    tlSvg.innerHTML = s;
    TL = { X, Xinv, nowX, X1m, todayStart, t0: ops.length ? ops[0].t : now, markers: ms };
    const lg = (svg: string, label: string) => `<span class="lg"><svg width="16" height="14" viewBox="0 0 16 14">${svg}</svg>${label}</span>`;
    sch.innerHTML = `<b>History</b>
      ${lg('<path d="M3 12V2M3 7C3 4 11 6 11 2" stroke="currentColor" stroke-width="1.6" fill="none"/>', 'fork')}
      ${lg('<path d="M11 12V2M11 7C11 10 3 8 3 12" stroke="currentColor" stroke-width="1.6" fill="none"/>', 'merge')}
      ${lg('<rect x="3.5" y="3.5" width="7" height="7" transform="rotate(45 7 7)" fill="none" stroke="currentColor" stroke-width="1.6"/>', 'rebase')}
      ${lg('<circle cx="7" cy="7" r="4" fill="none" stroke="currentColor" stroke-width="1.6"/>', 'new')}
      ${lg('<text x="8" y="11" font-size="9.5" font-weight="700" text-anchor="middle" fill="currentColor">Aa</text>', 'rename')}
      ${lg('<path d="M7 2v10" stroke="currentColor" stroke-width="2"/>', 'end')}
      ${lg('<circle cx="7" cy="7" r="5.5" fill="currentColor"/>', 'applied')}
      ${VIEW ? `<span class="hnote" title="Meetings older than what the app has loaded are not counted">${esc(HISTORY_NOTICE)}</span>` : ''}
      <span class="hint">${VIEW ? '← → step · N back to now' : 'drag the playhead or click a marker to see that day'} · ${ops.length} recorded change${ops.length === 1 ? '' : 's'}${DRAFT.length ? ` · <span class="dnote">${DRAFT.length} pending, not in history yet</span>` : ''}</span>`;
  }
  /** The history point under x. The line goes to x itself (`settle` puts it on the chosen marker),
   *  and the entry comes from the markers as DRAWN: a crowded day spreads them to the left of
   *  their true time, so between two of them the time at x may belong to neither. */
  const SNAP = 11;                                         // half the spacing of packed markers: no gap between them
  function viewAtX(x: number): void {
    if (!TL || !data.sorted.length) return;
    if (x >= TL.nowX - 5) { backToNow(); return; }
    const ops = data.sorted, ms = TL.markers;
    x = Math.max(Math.min(TL.X(TL.t0), ms.length ? ms[0].x : Infinity), x);
    let near: { seq: number; x: number } | null = null;
    for (const m of ms) if (Math.abs(m.x - x) <= SNAP && (!near || Math.abs(m.x - x) < Math.abs(near.x - x))) near = m;
    if (near) { setView({ idx: near.seq, x, seq: near.seq, t: ops[near.seq].t }); return; }
    if (x >= TL.X1m) {     // inside the zoomed "Today" strip: after the last marker left of the playhead
      const left = ms.filter((m) => m.op.t >= TL!.todayStart && m.x <= x).pop();
      let idx = left ? left.seq : -1;
      if (idx < 0) ops.forEach((o, i) => { if (o.t < TL!.todayStart) idx = i; });
      setView({ idx, x, seq: null, t: idx >= 0 ? ops[idx].t : TL.todayStart });
      return;
    }
    const k = ms.filter((m) => m.x <= x).length, left = ms[k - 1], right = ms[k];
    const t = Math.min(Math.max(TL.Xinv(x), left ? left.op.t : TL.t0), right ? right.op.t : Infinity);
    let idx = left ? left.seq : 0;
    for (let i = idx; i < (right ? right.seq : ops.length); i++) if (ops[i].t <= t) idx = i;
    setView({ idx, x, seq: null, t });
  }
  /** Mouse up: the line glides from where it was let go onto the marker it had chosen. */
  function settleHead(): void {
    const m = VIEW && VIEW.seq != null ? TL?.markers.find((r) => r.seq === VIEW!.seq) : undefined;
    if (!VIEW || !m || VIEW.x === m.x) return;
    const by = VIEW.x - m.x;
    VIEW = { ...VIEW, x: m.x }; renderTimeline();
    tlSvg.querySelector('.head')?.animate([{ transform: `translateX(${by}px)` }, { transform: 'none' }], { duration: 120, easing: 'ease-out' });
  }
  function viewAtMarker(seq: number): void {
    const m = TL?.markers.find((r) => r.seq === seq); if (!m) return;
    setView({ idx: seq, x: m.x, seq, t: data.sorted[seq].t });
  }
  function setView(v: { idx: number; x: number; seq: number | null; t: number }): void {
    if (scrub && VIEW && VIEW.idx === v.idx && VIEW.seq === v.seq && VIEW.t === v.t) { VIEW = v; renderTimeline(); return; }   // same tree: only the line moved
    if (EDIT) cancelEdit(); if (BUBBLE) closeBubble(); closeDialog(); closePalette();
    const was = !!VIEW;
    VIEW = v; VIEW_ST = stateAt(v.idx, v.t); SEL = null; render(true); keepInView(true);
    if (!was) host.onPast?.(true);
  }
  function backToNow(): void { if (!VIEW) return; VIEW = null; VIEW_ST = null; render(true); keepInView(true); host.onPast?.(false); }
  function stepMarker(dir: number): void {
    if (!TL) return; const ms = TL.markers;
    if (!VIEW) { if (dir < 0 && ms.length) viewAtMarker(ms[ms.length - 1].seq); return; }
    let k = VIEW.seq != null ? ms.findIndex((m) => m.seq === VIEW!.seq) : ms.findIndex((m) => m.x > VIEW!.x) - (dir > 0 ? 1 : 0);
    if (k < 0 && VIEW.seq == null) k = dir > 0 ? -1 : ms.length;
    const n = k + dir; if (n >= ms.length) { backToNow(); return; } if (n < 0) return; viewAtMarker(ms[n].seq);
  }
  let scrub = false, grab = 0;                             // grab: how far from the line it was taken hold of
  const xOf = (e: MouseEvent) => e.clientX - tlSvg.getBoundingClientRect().left;
  tlSvg.addEventListener('mousedown', (e) => {
    if (EDIT) commitEdit();
    root.focus({ preventScroll: true });
    const mk = (e.target as Element).closest('.mk') as SVGGElement | null;
    const onLabel = !!(e.target as Element).closest('.ph');
    if (mk) viewAtMarker(Number(mk.dataset.seq));
    grab = (mk || onLabel) && TL ? xOf(e) - (VIEW ? VIEW.x : TL.nowX) : 0;
    scrub = true; tlSvg.classList.add('scrub'); e.preventDefault();
    if (!mk && !onLabel) viewAtX(xOf(e));
  });
  const onScrubMove = (e: MouseEvent) => { if (scrub) viewAtX(xOf(e) - grab); };
  const onScrubUp = () => { if (!scrub) return; scrub = false; tlSvg.classList.remove('scrub'); settleHead(); };
  window.addEventListener('mousemove', onScrubMove);
  window.addEventListener('mouseup', onScrubUp);
  tlSvg.addEventListener('mousemove', (e) => {
    const mk = (e.target as Element).closest('.mk') as SVGGElement | null;
    if (!mk || scrub || !TL) { tip.style.display = 'none'; return; }
    const seq = Number(mk.dataset.seq), op = data.sorted[seq], d = describe(op, seq), m = TL.markers.find((r) => r.seq === seq)!;
    const wasUndone = undone().has(op.id);
    tip.innerHTML = `${fmtShort(op.t)} ${fmtTime(op.t)} · ${d.title}${wasUndone ? ' <span class="m">(undone)</span>' : ''}<br><span class="m">${d.lines ? d.lines.map(esc).join('<br>') : d.sub}</span>`;
    tip.style.display = 'block';
    const w = tip.offsetWidth; tip.style.left = Math.min(tlSvg.clientWidth - w - 8, Math.max(8, m.x - 20)) + 'px'; tip.style.top = (TR - 62 - (d.lines ? (d.lines.length - 1) * 16 : 0)) + 'px';
  });
  tlSvg.addEventListener('mouseleave', () => { tip.style.display = 'none'; });

  // ── keyboard (root only) ───────────────────────────────────────────────
  const onKey = (e: KeyboardEvent): void => {
    const tag = (e.target as HTMLElement).tagName;
    if (BUBBLE || DIALOG) {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (BUBBLE) confirmMerge(); else confirmDialog(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (BUBBLE) cancelMerge(); else closeDialog(); }
      return;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement).isContentEditable) return;
    if (handleKey(e)) { e.preventDefault(); e.stopPropagation(); }
  };
  function handleKey(e: KeyboardEvent): boolean {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'z') { if (e.shiftKey) redo(); else undo(); return true; }
    if (mod || e.altKey) return false;
    if (VIEW) {
      if (e.key === 'n' || e.key === 'N' || e.key === 'Escape') { backToNow(); return true; }
      if (e.key === 'ArrowLeft') { stepMarker(-1); return true; }
      if (e.key === 'ArrowRight') { stepMarker(1); return true; }
      return false;
    }
    if (e.key === 'ArrowLeft' && !SEL) { stepMarker(-1); return true; }
    if (PALETTE && e.key === 'Escape') { closePalette(); return true; }
    if (e.key === 'Enter' && SEL && !effArchived(LIVE, SEL)) { startRename(SEL); return true; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && SEL && !effArchived(LIVE, SEL)) { archive(SEL); return true; }
    if (e.key === 'Escape' && SEL) { setSel(null); render(false); return true; }
    return false;
  }
  root.addEventListener('keydown', onKey);

  // ── misc ───────────────────────────────────────────────────────────────
  let toastT = 0;
  function toast(msg: string): void {
    toastEl.textContent = msg; toastEl.classList.add('on');
    clearTimeout(toastT); toastT = window.setTimeout(() => toastEl.classList.remove('on'), 2600);
  }
  const ro = new ResizeObserver(() => {
    if (STALE && root.offsetParent !== null) render(false);
    if (!fitted && cv.clientWidth) { fitted = true; fit(); } else keepInView(false);
    renderExtras();
  });
  ro.observe(root);

  // test / inspection hooks (browser harness only)
  if (document.documentElement.dataset.harness === '1') {
    const plain = (st: St) => Object.fromEntries([...st.nodes.values()].map((x) => [x.id, { name: x.name, parent: x.parent, archived: x.archived, n: x.n, mergedInto: x.mergedInto, color: x.color, order: x.order }]));
    (window as unknown as { __imap: unknown }).__imap = {
      live: () => plain(LIVE), applied: () => plain(BASE), view: () => plain(viewState()),
      ops: () => data.sorted.length, isHistory: () => isPast(),
      lastOp: () => data.sorted[data.sorted.length - 1],
      draft: () => DROWS.map((r) => ({ kind: r.op.kind, text: r.plain, deps: [...r.deps], drop: [...r.drop] })),
      drafted: () => [...root.querySelectorAll('.nd.drafted:not(.gone)')].map((e) => (e as HTMLElement).dataset.id),
      panel: () => (dpanel.classList.contains('on') ? { count: Number(dpanel.querySelector('.dc')?.textContent || 0), rows: [...dpanel.querySelectorAll('li')].map((li) => (li.querySelector('.dt') as HTMLElement).innerText), deps: [...dpanel.querySelectorAll('li')].map((li) => (li.querySelector('.dd') as HTMLElement | null)?.innerText || '') } : null),
      xRect: (k: number) => { const x = dpanel.querySelector(`.dx[data-k="${k}"]`) as HTMLElement | null; const r = x?.getBoundingClientRect(); return r && { x: r.left + r.width / 2, y: r.top + r.height / 2, title: x!.title }; },
      dialog: () => DIALOG && DIALOG.innerText,
      toast: () => toastEl.textContent,
      forkCands: () => (PENDING ? PENDING.cands.map((c) => ({ ...c, on: PENDING!.bring.includes(c.key) })) : null),
      carry: () => Object.fromEntries(DCARRY),
      historyNotice: () => (sch.querySelector('.hnote') as HTMLElement | null)?.innerText ?? null,
      viewInfo: () => VIEW && { ...VIEW },
      header: () => sh.innerText,
      markers: () => { const r = tlSvg.getBoundingClientRect(); return (TL?.markers ?? []).map((m) => ({ seq: m.seq, kind: m.kind, x: m.x + r.left, y: TR + r.top, t: m.op.t })); },
      timeline: () => { const r = tlSvg.getBoundingClientRect(); return { left: r.left, trackY: TR + r.top, nowX: (TL?.nowX ?? 0) + r.left }; },
      xForTime: (t: number) => (TL ? TL.X(t) : 0) + tlSvg.getBoundingClientRect().left,
      wkbars: () => tlSvg.querySelectorAll('.wkbar').length,
      idByName: (n: string) => [...LIVE.nodes.values()].find((x) => x.name === n && !x.archived)?.id,
      busy: () => !!(ANIM || DRAG || BUSY),
      /** Where the layout puts every node of the tree shown (page px: left edge, vertical centre). */
      target: () => { const c = cv.getBoundingClientRect(); return Object.fromEntries([...(L?.pos ?? [])].map(([id, p]) => { const a = toScr(p.x, p.y); return [id, [a.x + c.left, a.y + c.top]]; })); },
      sel: () => SEL,
      editing: () => EDIT && { ...EDIT },
      nodeRect: (id: string) => { const r = els.get(id)?.getBoundingClientRect(); return r && { x: r.left, y: r.top, w: r.width, h: r.height }; },
      laneRect: (id: string) => {
        const r = L?.lanes.get(id); if (!r || !L) return null; const c = cv.getBoundingClientRect();
        const a = toScr(r.x0, r.y0), b = toScr(r.x1, r.y1); const p = L.pos.get(id)!;
        return { x0: a.x + c.left, y0: a.y + c.top, x1: b.x + c.left, y1: b.y + c.top, gapX1: toScr(L.colX[p.d + 1], 0).x + c.left, nodeY: toScr(0, p.y).y + c.top };
      },
      slotRects: () => (L ? L.slots.map((s) => { const c = cv.getBoundingClientRect(); const a = toScr(s.x0, s.y0), b = toScr(s.x1, s.y1); return { parent: s.parent, before: s.before, after: s.after, x: (a.x + b.x) / 2 + c.left, y: (a.y + b.y) / 2 + c.top }; }) : []),
      indicators: () => ({ rebase: indR.style.display === 'block', slot: indS.style.display === 'block', merge: indM.style.display === 'block', chip: chip.className.replace('chip', '').trim(), chipText: chip.textContent }),
      bubble: () => BUBBLE && { src: BUBBLE.src, dst: BUBBLE.dst, text: BUBBLE.el.innerText },
    };
  }

  applyVP(); render(false);
  requestAnimationFrame(() => { if (!fitted && cv.clientWidth) { fitted = true; fit(); } });

  return {
    update(d: MapData) {
      data = d;
      if (APPLYING !== null && d.sorted.length > APPLYING) {
        // only the ops the Apply sent leave the draft; edits staged meanwhile stay (review 7)
        const sent = SENT ?? new Set<Body>();
        for (const op of sent) if (op.kind === 'fork') DCARRY.delete(op.node);
        APPLYING = null; SENT = null; DRAFT = DRAFT.filter((op) => !sent.has(op)); DREDO = [];
      }
      recompute();
      if (VIEW) VIEW_ST = stateAt(VIEW.idx, VIEW.t);
      render(); keepInView(true);
    },
    select(id: string | null) {
      if (SEL === id) return;
      SEL = id && LIVE.nodes.get(id) ? id : null; render(false);
    },
    destroy() {
      destroyed = true;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('mousemove', onScrubMove);
      window.removeEventListener('mouseup', onScrubUp);
      root.classList.remove('with-tl');
      root.removeEventListener('keydown', onKey);
      ro.disconnect();
      if (ANIM) cancelAnimationFrame(ANIM);
      clearTimeout(toastT);
      root.innerHTML = '';
    },
  };
}
