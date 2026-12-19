// Intent op log — the source of truth for the intent TREE from the op-log
// build on (T-743). Every device appends ops to its OWN file
// `intent-ops/<deviceId>.json` (cloudStore CLOUD_DIRS); the tree is a
// deterministic replay over the union of every device's ops.
//
//   op id      `<device>:<seq>` for authored ops; `snapshot:<hash>` and
//              `import:<hash>` for ops several devices derive independently
//              from the same input (content-addressed, so N devices that
//              derive the same op produce ONE op after the union dedupes).
//   order      (t, device, seq) — `t` is a hybrid logical clock (ms, always
//              past every t / LWW clock this device has seen).
//   skipping   an op that would make a cycle, or whose target is missing,
//              is skipped — by the same rule on every device, so every
//              device converges on the same tree — and reported.
//   undo       `{kind:'undo', target}` makes the target (a whole group, or
//              another undo = redo) ineffective. Only earlier targets count.
//   merge      A → B: A is archived (name unchanged), its live children move
//              under B, and an alias A → B is recorded. Event assignments are
//              never rewritten: readers map ids through the alias (chains
//              resolved). Replaying up to an index or a time gives the alias
//              map as it was then.
//
// intents.json (the 0.8.58 LWW file) keeps being written as a MATERIALIZED
// snapshot of the replay so 0.8.58 peers keep working. Each key written that
// way gets a marker entry `x|<key>` whose value is the clock it was written
// at. A key whose value differs from the replay and whose marker does not
// match its clock was changed by an older build → an `import` op (id from
// key + clock). A marker-matching key is another new-version device's write
// back — never imported, whatever order the files arrive in. An entry whose
// clock is not past the op that last set that field is merely stale.
//
// Pure — no I/O, no clock. Tested by tests/intents/oplog.mjs.

import {
  INTENT_COLORS, aliasIds, normalizeLww, resolveAlias, stableJson, type Intent, type LwwEntry, type LwwFile,
} from './intents';

export const INTENT_OPS_DIR = 'intent-ops';
export { aliasIds, resolveAlias };

export type IntentField = 'name' | 'parent' | 'color' | 'archived' | 'order' | 'createdAt';
export const INTENT_FIELDS: readonly IntentField[] = ['name', 'parent', 'color', 'archived', 'order', 'createdAt'];

export interface NodeSpec {
  node: string;
  name: string;
  parent: string | null;
  color: string;
  order: number;
  createdAt: number;
}

export type IntentOpBody =
  | { kind: 'snapshot'; intents: Intent[]; clocks?: SnapshotClocks }
  | ({ kind: 'create' } & NodeSpec)
  | ({ kind: 'fork' } & NodeSpec)
  | { kind: 'rename'; node: string; name: string }
  | { kind: 'move'; node: string; parent: string | null; order?: number }
  | { kind: 'merge'; node: string; into: string }
  | { kind: 'archive'; node: string }
  | { kind: 'unarchive'; node: string }
  | { kind: 'color'; node: string; color: string }
  | { kind: 'reorder'; node: string; order: number }
  | { kind: 'group'; ops: IntentOpBody[]; carry?: CarryItem[] }
  | { kind: 'undo'; target: string }
  | { kind: 'import'; node: string; field: IntentField; value: unknown; key: string; clock: number };

export type IntentOp = IntentOpBody & { id: string; t: number };

/**
 * Per-key LWW clocks of a snapshot (`<id>` → field → clock). A snapshot sorts
 * at ONE t, but each field it carries only wins over what the replay already
 * holds when its own clock is newer — so two Macs upgrading from divergent
 * 0.8.58 files keep both sides' edits, and a lagging Mac's later snapshot
 * cannot revert an earlier op-log edit with its older values.
 */
export type SnapshotClocks = Record<string, Partial<Record<IntentField, number>>>;

/** A peer op this far past `now` is ignored (and logged) until real time catches up. */
export const REMOTE_FUTURE_MS = 24 * 3600_000;
/** Local stamping warns when it has to go this far past `now`. */
export const LOCAL_AHEAD_MS = 5 * 60_000;

/**
 * Fork "bring meetings": a meeting assignment a group moves to a new intent.
 * `key` is an event-intents.json key (`e|<eventId>`, or `s|<recurringEventId>`
 * for a whole series rule); `prev` the value it held before Apply (null =
 * absent), `next` the value Apply wrote. Replay IGNORES carry — the tree is
 * unaffected; the writes are plain LWW entries made once by the device that
 * applied / undid / redid (see carryRestore).
 */
export interface CarryItem { key: string; prev: unknown; next: unknown }
/** What the renderer asks for: move `key`'s assignment from intent `from` to `to`. */
export interface CarryRequest { key: string; from: string; to: string }
export const CARRY_KEY_RE = /^[es]\|.+/;

export interface OpFile { version: 1; device: string; ops: IntentOp[] }

export interface ReplayNode extends Intent { mergedInto: string | null }

export interface SkippedOp { id: string; sub?: number; kind: string; reason: string }

export interface ReplayState {
  nodes: Map<string, ReplayNode>;
  /** merged id → id it was merged into (one hop; use resolveAlias). */
  alias: Record<string, string>;
  skipped: SkippedOp[];
  /** Ids made ineffective by an effective undo (up to the replay point). */
  reverted: Set<string>;
  /** `<node>|<field>` → t of the op that last set it (feeds the import rule). */
  fieldT: Map<string, number>;
}

// ── ids, hashing, clocks ──────────────────────────────────────────────────

/** 64-bit FNV-1a as 16 hex chars (pure, same on every platform). */
export function hash64(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0xcbf29ce4;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c ^ (h1 >>> 7), 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function parseOpId(id: string): { device: string; seq: number | string } {
  const k = id.lastIndexOf(':');
  if (k < 0) return { device: id, seq: 0 };
  const dev = id.slice(0, k);
  const s = id.slice(k + 1);
  return { device: dev, seq: /^\d+$/.test(s) ? Number(s) : s };
}

/** Next HLC timestamp: ≥ now, strictly after everything seen. */
export function nextHlc(seenMax: number, now: number): number {
  return Math.max(Math.floor(now), Math.floor(seenMax) + 1);
}

export function compareOps(a: IntentOp, b: IntentOp): number {
  if (a.t !== b.t) return a.t - b.t;
  const pa = parseOpId(a.id), pb = parseOpId(b.id);
  if (pa.device !== pb.device) return pa.device < pb.device ? -1 : 1;
  if (typeof pa.seq === 'number' && typeof pb.seq === 'number') return pa.seq - pb.seq;
  const sa = String(pa.seq), sb = String(pb.seq);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

/** Union of every device's ops: dedupe by id (first seen wins — ids are unique per author), sorted. */
export function unionOps(lists: ReadonlyArray<readonly IntentOp[]>): IntentOp[] {
  const byId = new Map<string, IntentOp>();
  for (const l of lists) for (const op of l) if (!byId.has(op.id)) byId.set(op.id, op);
  return [...byId.values()].sort(compareOps);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function validBody(o: unknown, depth = 0): o is IntentOpBody {
  if (!isObj(o) || typeof o.kind !== 'string') return false;
  switch (o.kind) {
    case 'snapshot': return Array.isArray(o.intents) && (o.clocks === undefined || isObj(o.clocks));
    case 'create': case 'fork':
      return typeof o.node === 'string' && typeof o.name === 'string';
    case 'rename': return typeof o.node === 'string' && typeof o.name === 'string';
    case 'move': return typeof o.node === 'string' && (o.parent === null || typeof o.parent === 'string');
    case 'merge': return typeof o.node === 'string' && typeof o.into === 'string';
    case 'archive': case 'unarchive': return typeof o.node === 'string';
    case 'color': return typeof o.node === 'string' && typeof o.color === 'string';
    case 'reorder': return typeof o.node === 'string' && typeof o.order === 'number';
    case 'group': return depth < 4 && Array.isArray(o.ops) && o.ops.every((x) => validBody(x, depth + 1))
      && (o.carry === undefined || (Array.isArray(o.carry) && o.carry.every((c) => isObj(c) && typeof c.key === 'string' && CARRY_KEY_RE.test(c.key))));
    case 'undo': return typeof o.target === 'string';
    case 'import': return typeof o.node === 'string' && typeof o.field === 'string'
      && (INTENT_FIELDS as readonly string[]).includes(o.field) && typeof o.key === 'string';
    default: return false;
  }
}

/** Shape check for an op body arriving over IPC. */
export function isIntentOpBody(o: unknown): o is IntentOpBody {
  return validBody(o);
}

/** Tolerant parse of one device file. Garbage ops are dropped, never thrown. */
export function parseOpFile(body: string | null | undefined): OpFile | null {
  if (!body) return null;
  let j: unknown;
  try { j = JSON.parse(body); } catch { return null; }
  if (!isObj(j)) return null;
  const ops = Array.isArray(j.ops) ? j.ops.filter((o): o is IntentOp =>
    isObj(o) && typeof o.id === 'string' && typeof o.t === 'number' && Number.isFinite(o.t) && validBody(o)) : [];
  return { version: 1, device: typeof j.device === 'string' ? j.device : '', ops };
}

export function serializeOpFile(f: OpFile): string {
  return JSON.stringify(f, null, 1);
}

/** Largest t / seq in a set of ops (seq only for the given device). */
export function opsMaxT(ops: readonly IntentOp[]): number {
  return ops.reduce((m, o) => Math.max(m, o.t), 0);
}
export function nextSeq(ops: readonly IntentOp[], device: string): number {
  let m = 0;
  for (const o of ops) {
    const p = parseOpId(o.id);
    if (p.device === device && typeof p.seq === 'number') m = Math.max(m, p.seq);
  }
  return m + 1;
}

// ── replay ────────────────────────────────────────────────────────────────

const blank = (): ReplayState => ({ nodes: new Map(), alias: {}, skipped: [], reverted: new Set(), fieldT: new Map() });

function isUnder(st: ReplayState, id: string, anc: string): boolean {
  const seen = new Set<string>();
  let c = st.nodes.get(id);
  while (c && c.parent && !seen.has(c.id)) {
    seen.add(c.id);
    if (c.parent === anc) return true;
    c = st.nodes.get(c.parent);
  }
  return false;
}

function placeholder(id: string): ReplayNode {
  return { id, name: '', parent: null, color: INTENT_COLORS[0], archived: false, order: 0, createdAt: 0, mergedInto: null };
}

/** Apply one op body. Returns a reason when it was skipped (state untouched). */
function applyBody(st: ReplayState, op: IntentOpBody, t: number, report: (sub: number | undefined, kind: string, reason: string) => void, sub?: number): void {
  const N = st.nodes;
  const skip = (reason: string): void => report(sub, op.kind, reason);
  const set = (node: string, ...fields: IntentField[]): void => { for (const f of fields) st.fieldT.set(`${node}|${f}`, t); };
  switch (op.kind) {
    case 'snapshot': {
      for (const i of op.intents) {
        if (!isObj(i) || typeof i.id !== 'string') continue;
        const prev = N.get(i.id);
        const val: Intent = {
          id: i.id, name: typeof i.name === 'string' ? i.name : '',
          parent: typeof i.parent === 'string' && i.parent ? i.parent : null,
          color: typeof i.color === 'string' ? i.color : INTENT_COLORS[0],
          archived: i.archived === true,
          order: typeof i.order === 'number' ? i.order : 0,
          createdAt: typeof i.createdAt === 'number' ? i.createdAt : 0,
        };
        const ck = isObj(op.clocks) && isObj(op.clocks[i.id]) ? op.clocks[i.id] as Partial<Record<IntentField, unknown>> : null;
        const node: ReplayNode = prev ?? { ...placeholder(i.id) };
        for (const f of INTENT_FIELDS) {
          const c = ck ? (typeof ck[f] === 'number' ? ck[f] as number : 0) : t;
          const k = `${i.id}|${f}`;
          if (prev && (st.fieldT.get(k) ?? -Infinity) > c) continue; // the replay already has a newer value
          (node as unknown as Record<string, unknown>)[f] = val[f];
          st.fieldT.set(k, c);
        }
        N.set(i.id, node);
      }
      // A snapshot taken from a file with a cycle: break it the way
      // intentsFromFile does (the node becomes a root).
      for (const n of N.values()) if (n.parent && (!N.has(n.parent) || isUnder(st, n.parent, n.id) || n.parent === n.id)) n.parent = null;
      return;
    }
    case 'create': case 'fork': {
      if (N.has(op.node) && N.get(op.node)!.name) return skip('exists');
      if (op.parent && !N.has(op.parent)) return skip('parent missing');
      N.set(op.node, {
        id: op.node, name: op.name, parent: op.parent ?? null, color: op.color,
        archived: false, order: op.order, createdAt: op.createdAt, mergedInto: null,
      });
      set(op.node, ...INTENT_FIELDS);
      return;
    }
    case 'rename': {
      const x = N.get(op.node); if (!x) return skip('missing');
      x.name = op.name; set(op.node, 'name'); return;
    }
    case 'move': {
      const x = N.get(op.node); if (!x) return skip('missing');
      if (op.parent !== null) {
        if (!N.has(op.parent)) return skip('parent missing');
        if (op.parent === op.node || isUnder(st, op.parent, op.node)) return skip('cycle');
      }
      x.parent = op.parent; set(op.node, 'parent');
      if (typeof op.order === 'number') { x.order = op.order; set(op.node, 'order'); }
      return;
    }
    case 'merge': {
      const x = N.get(op.node), y = N.get(op.into);
      if (!x || !y) return skip('missing');
      if (op.node === op.into || isUnder(st, op.into, op.node)) return skip('cycle');
      if (resolveAlias(st.alias, op.into) === op.node) return skip('cycle');
      if (x.mergedInto) return skip('already merged');
      x.archived = true;
      x.mergedInto = op.into;
      st.alias[op.node] = op.into;
      set(op.node, 'archived');
      let k = 0;
      for (const c of [...N.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
        if (c.parent === op.node && !c.archived) { c.parent = op.into; c.order = t + (++k); set(c.id, 'parent', 'order'); }
      }
      return;
    }
    case 'archive': case 'unarchive': {
      const x = N.get(op.node); if (!x) return skip('missing');
      if (op.kind === 'unarchive' && x.mergedInto) return skip('merged');
      x.archived = op.kind === 'archive'; set(op.node, 'archived'); return;
    }
    case 'color': {
      const x = N.get(op.node); if (!x) return skip('missing');
      x.color = op.color; set(op.node, 'color'); return;
    }
    case 'reorder': {
      const x = N.get(op.node); if (!x) return skip('missing');
      x.order = op.order; set(op.node, 'order'); return;
    }
    case 'group':
      op.ops.forEach((o, k) => applyBody(st, o, t, report, k));
      return;
    case 'import': {
      let x = N.get(op.node);
      if (op.field === 'parent') {
        const p = typeof op.value === 'string' && op.value ? op.value : null;
        if (p !== null) {
          if (!N.has(p)) return skip('parent missing');
          if (p === op.node || (x && isUnder(st, p, op.node))) return skip('cycle');
        }
        if (!x) { x = placeholder(op.node); N.set(op.node, x); }
        x.parent = p; set(op.node, 'parent'); return;
      }
      if (!x) { x = placeholder(op.node); N.set(op.node, x); }
      set(op.node, op.field);
      switch (op.field) {
        case 'name': x.name = typeof op.value === 'string' ? op.value : ''; break;
        case 'color': if (typeof op.value === 'string') x.color = op.value; break;
        case 'archived': x.archived = op.value === true; break;
        case 'order': if (typeof op.value === 'number') x.order = op.value; break;
        case 'createdAt': if (typeof op.value === 'number') x.createdAt = op.value; break;
      }
      return;
    }
    case 'undo': return;
  }
}

/** Ops made ineffective by an effective undo, among sorted[0..upTo]. */
export function revertedSet(sorted: readonly IntentOp[], upTo = sorted.length - 1): Set<string> {
  const idx = new Map<string, number>();
  for (let i = 0; i <= upTo && i < sorted.length; i++) idx.set(sorted[i].id, i);
  const reverted = new Set<string>();
  for (let i = Math.min(upTo, sorted.length - 1); i >= 0; i--) {
    const op = sorted[i];
    if (op.kind !== 'undo' || reverted.has(op.id)) continue;
    const ti = idx.get(op.target);
    if (ti !== undefined && ti < i) reverted.add(op.target);
  }
  return reverted;
}

/**
 * Replay sorted (unionOps) ops up to and including index `upTo` (default:
 * all). Deterministic for a given op SET — file read order is irrelevant.
 */
export function replayOps(sorted: readonly IntentOp[], upTo = sorted.length - 1): ReplayState {
  const st = blank();
  st.reverted = revertedSet(sorted, upTo);
  for (let i = 0; i <= upTo && i < sorted.length; i++) {
    const op = sorted[i];
    if (op.kind === 'undo' || st.reverted.has(op.id)) continue;
    applyBody(st, op, op.t, (sub, kind, reason) => st.skipped.push({ id: op.id, ...(sub !== undefined ? { sub } : {}), kind, reason }));
  }
  return st;
}

/** The tree as it was at time T (every op with t ≤ T) — the history view. */
export function replayUntil(sorted: readonly IntentOp[], T: number): ReplayState {
  let upTo = -1;
  while (upTo + 1 < sorted.length && sorted[upTo + 1].t <= T) upTo++;
  return replayOps(sorted, upTo);
}

/** Visible intents (named nodes), in the shape the rest of the app reads. */
export function replayIntents(st: ReplayState): Intent[] {
  const out: Intent[] = [];
  for (const n of st.nodes.values()) {
    if (!n.name.trim()) continue;
    const { mergedInto: _m, ...i } = n;
    out.push({ ...i });
  }
  const ids = new Set(out.map((i) => i.id));
  for (const i of out) if (i.parent && !ids.has(i.parent)) i.parent = null;
  return out;
}

/** Would `body` apply cleanly (nothing skipped) on top of `sorted`? */
export function bodySkips(sorted: readonly IntentOp[], body: IntentOpBody, t: number): SkippedOp[] {
  const st = replayOps(sorted);
  const out: SkippedOp[] = [];
  applyBody(st, body, t, (sub, kind, reason) => out.push({ id: 'pending', ...(sub !== undefined ? { sub } : {}), kind, reason }));
  return out;
}

// ── undo / redo targets ───────────────────────────────────────────────────

/** `device`'s own ops, newest (highest seq) first. */
function ownNewestFirst(sorted: readonly IntentOp[], device: string): IntentOp[] {
  return sorted.filter((o) => { const p = parseOpId(o.id); return p.device === device && typeof p.seq === 'number'; })
    .sort((a, b) => (parseOpId(b.id).seq as number) - (parseOpId(a.id).seq as number));
}

/**
 * The newest effective non-undo op (what ⌘Z reverts), or null. With
 * `device`: only that device's own ops, newest by seq — ⌘Z never reverts
 * another Mac's edit, and per-key timestamps can't reorder it.
 */
export function undoTarget(sorted: readonly IntentOp[], device?: string): string | null {
  const rv = revertedSet(sorted);
  if (device) {
    for (const op of ownNewestFirst(sorted, device)) {
      if (rv.has(op.id) || op.kind === 'undo') continue;
      return op.id;
    }
    return null;
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    const op = sorted[i];
    if (rv.has(op.id)) continue;
    if (op.kind === 'undo') continue;
    if (op.kind === 'snapshot' || op.kind === 'import') return null; // never undo the upgrade / older builds' edits
    return op.id;
  }
  return null;
}

/** The undo op that ⇧⌘Z cancels: the newest effective undo with no effective edit after it. */
export function redoTarget(sorted: readonly IntentOp[], device?: string): string | null {
  const rv = revertedSet(sorted);
  const list = device ? ownNewestFirst(sorted, device) : [...sorted].reverse();
  for (const op of list) {
    if (rv.has(op.id)) continue;
    if (op.kind !== 'undo') return null;
    const target = sorted.find((o) => o.id === op.target);
    if (target && target.kind !== 'undo') return op.id;
    // an effective redo (undo of an undo) — keep looking further back
  }
  return null;
}

// ── LWW bridge (0.8.58 compatibility) ─────────────────────────────────────

const ikey = (id: string, f: IntentField): string => `i|${id}|${f}`;
const markerKey = (key: string): string => `x|${key}`;
const KEY_RE = /^i\|(.+)\|(name|parent|color|archived|order|createdAt)$/;

/** Every intent in an LWW file as a snapshot list (raw values, no fix-ups beyond typing). */
function lwwRecords(f: LwwFile): Intent[] {
  const ids = new Set<string>();
  for (const k of Object.keys(f.entries)) { const m = KEY_RE.exec(k); if (m) ids.add(m[1]); }
  const out: Intent[] = [];
  for (const id of [...ids].sort()) {
    const v = (fld: IntentField): unknown => f.entries[ikey(id, fld)]?.v;
    const name = v('name');
    if (typeof name !== 'string' || !name.trim()) continue;
    const parent = v('parent'), color = v('color'), order = v('order'), createdAt = v('createdAt');
    out.push({
      id, name,
      parent: typeof parent === 'string' && parent ? parent : null,
      color: typeof color === 'string' && color ? color : INTENT_COLORS[0],
      archived: v('archived') === true,
      order: typeof order === 'number' ? order : 0,
      createdAt: typeof createdAt === 'number' ? createdAt : 0,
    });
  }
  return out;
}

/** Largest clock in an LWW file (feeds the HLC). */
export function lwwMaxClock(raw: unknown): number {
  const f = normalizeLww(raw);
  return Object.values(f.entries).reduce((m, e) => Math.max(m, e.c), 0);
}

/**
 * The first-upgrade op: the whole 0.8.58 tree as one snapshot. Its id is
 * a hash of the content, so Macs upgrading from the same file make ONE op.
 * null when the file holds no intents (zero-intent users get nothing).
 */
export function snapshotOpFromLww(raw: unknown, maxClock = Infinity): IntentOp | null {
  const f = normalizeLww(raw);
  const intents = lwwRecords(f);
  if (!intents.length) return null;
  const clocks: SnapshotClocks = {};
  let t = 0;
  for (const i of intents) {
    const c: Partial<Record<IntentField, number>> = {};
    for (const fld of INTENT_FIELDS) {
      const e = f.entries[ikey(i.id, fld)];
      if (!e) continue;
      c[fld] = Math.min(e.c, maxClock);
      t = Math.max(t, c[fld]!);
    }
    clocks[i.id] = c;
  }
  const body = stableJson({ intents, clocks });
  return { id: `snapshot:${hash64(body)}`, t, kind: 'snapshot', intents, clocks };
}

/** What the replay says each LWW key should hold (undefined = absent). */
function desiredValue(st: ReplayState, id: string, f: IntentField): unknown {
  const n = st.nodes.get(id);
  if (!n || !n.name.trim()) return undefined;
  return f === 'parent' ? (n.parent && st.nodes.get(n.parent)?.name.trim() ? n.parent : null) : n[f];
}

const sameValue = (a: unknown, b: unknown): boolean => stableJson(a ?? null) === stableJson(b ?? null);

/** Was this key's current value written by a new-version device's write-back? */
function isWriteBack(f: LwwFile, key: string, e: LwwEntry): boolean {
  return f.entries[markerKey(key)]?.v === e.c;
}

/**
 * LWW keys an older build changed that the replay doesn't reflect →
 * `import` ops. A key counts only when its value DIFFERS from the replay
 * and it is not a marked write-back. Id = hash(key, clock): every device
 * spotting the same edit makes the same op.
 */
export function importOpsFromLww(raw: unknown, st: ReplayState, maxClock = Infinity): IntentOp[] {
  const f = normalizeLww(raw);
  const out: IntentOp[] = [];
  for (const [key, e] of Object.entries(f.entries)) {
    const m = KEY_RE.exec(key);
    if (!m) continue;
    const [, id, field] = m as unknown as [string, string, IntentField];
    if (isWriteBack(f, key, e)) continue;
    if (e.c > maxClock) continue; // a clock far past now: ignored until real time catches up
    // Stale, not an edit: an op newer than this entry already set the field
    // (the op file arrived before the LWW file caught up).
    if (e.c <= (st.fieldT.get(`${id}|${field}`) ?? -Infinity)) continue;
    const node = st.nodes.get(id);
    const cur = node ? (field === 'parent' ? node.parent : node[field]) : undefined;
    if (node && sameValue(cur, e.v)) continue;
    if (!node && e.v === undefined) continue;
    // Only a NAME makes an unknown node exist; other fields of a node the
    // replay never had (and no name for) carry nothing visible.
    if (!node && field !== 'name' && f.entries[ikey(id, 'name')]?.v === undefined) continue;
    if (field === 'name' && e.v === undefined && !node?.name) continue;
    out.push({
      id: `import:${hash64(`${key}|${e.c}`)}`, t: e.c, kind: 'import',
      node: id, field, value: e.v === undefined ? null : e.v, key, clock: e.c,
    });
  }
  return out.sort(compareOps);
}

export interface WriteBackOpts {
  /** Newest op t this device has replayed. */
  seenT: number;
  /** key → clock of THIS device's own earlier write-backs (never "another device's"). */
  own?: ReadonlyMap<string, number>;
  /** Ignore the "another device knows more" rule: the pure projection of the replay (UI / CLI). */
  force?: boolean;
}

/**
 * The materialized LWW file: the replay written back in 0.8.58's format.
 * Only keys whose value differs are stamped, each with its `x|key` marker.
 * The clock is the time of the op that set the field (fieldT) — never the
 * processing time, so a later 0.8.58 edit still wins LWW over a late
 * write-back — and past the entry it replaces. A key holding ANOTHER
 * device's marked write-back with a clock past `seenT` (it knows ops we
 * don't yet) is left alone, unless it is a deletion: ops never delete a
 * node, so a tombstone write-back only ever comes from missing data.
 * Returns null when nothing would change.
 */
export function writeBackLww(raw: unknown, st: ReplayState, opts: WriteBackOpts): LwwFile | null {
  const { seenT, own, force } = opts;
  const f = normalizeLww(raw);
  const entries = { ...f.entries };
  const ids = new Set<string>(st.nodes.keys());
  for (const k of Object.keys(entries)) { const m = KEY_RE.exec(k); if (m) ids.add(m[1]); }
  let stamped = 0;
  for (const id of [...ids].sort()) {
    const alive = desiredValue(st, id, 'name') !== undefined;
    for (const field of INTENT_FIELDS) {
      if (!alive && field !== 'name') continue;
      const key = ikey(id, field);
      const e = entries[key];
      const want = desiredValue(st, id, field);
      if (e ? sameValue(e.v, want) && (e.v === undefined) === (want === undefined) : want === undefined) continue;
      if (!force && e && e.v !== undefined && isWriteBack(f, key, e) && e.c > seenT && own?.get(key) !== e.c) continue;
      const c = Math.max(Math.floor(st.fieldT.get(`${id}|${field}`) ?? 0), e ? e.c + 1 : 1);
      stamped = Math.max(stamped, c);
      entries[key] = want === undefined ? { c } : { c, v: want };
      entries[markerKey(key)] = { c, v: c };
    }
  }
  if (!stamped) return null;
  return { version: 1, entries, updatedAt: Math.max(f.updatedAt, stamped) };
}


// ── local stamping (per key) ──────────────────────────────────────────────

/** Node ids an op body reads or writes (group: all parts; merge: + moved children). */
function bodyNodes(st: ReplayState, b: IntentOpBody, out: Set<string>): void {
  switch (b.kind) {
    case 'group': for (const x of b.ops) bodyNodes(st, x, out); return;
    case 'undo': case 'snapshot': return;
    case 'merge':
      out.add(b.node); out.add(b.into);
      for (const n of st.nodes.values()) if (n.parent === b.node) out.add(n.id);
      return;
    case 'create': case 'fork': case 'move':
      out.add(b.node); if (b.parent) out.add(b.parent); return;
    default: out.add(b.node);
  }
}

/**
 * The t for new authored ops: past `now` and past every clock of the KEYS
 * they touch (fieldT, the LWW entry, and for an undo every op of its chain)
 * — not past the newest t anywhere. One peer's fast clock then only pushes
 * the fields it actually set, and a later 0.8.58 edit of another field is
 * not judged stale. `ownLastT` keeps this device's ops in authored order.
 */
export function stampT(sorted: readonly IntentOp[], st: ReplayState, lww: unknown, bodies: readonly IntentOpBody[], now: number, ownLastT: number): number {
  const f = normalizeLww(lww);
  const nodes = new Set<string>();
  let m = ownLastT;
  const byId = new Map(sorted.map((o) => [o.id, o]));
  for (const b of bodies) {
    bodyNodes(st, b, nodes);
    if (b.kind === 'undo') {
      let cur = byId.get(b.target), k = 0;
      while (cur && k++ < 1000) {
        m = Math.max(m, cur.t);
        if (cur.kind !== 'undo') { bodyNodes(st, cur, nodes); break; }
        cur = byId.get(cur.target);
      }
      for (const o of sorted) if (o.kind === 'undo' && o.target === b.target) m = Math.max(m, o.t);
    }
  }
  for (const n of nodes) for (const fld of INTENT_FIELDS) {
    m = Math.max(m, st.fieldT.get(`${n}|${fld}`) ?? 0, f.entries[ikey(n, fld)]?.c ?? 0);
  }
  return Math.max(Math.floor(now), Math.floor(m) + 1);
}

// ── fork carry (bring meetings) ──────────────────────────────────────────
//
// Idempotency: assignments are LWW entries, not ops. Apply writes `next`
// for each carried key ONCE, on the applying device; peers get those
// entries through event-intents.json sync and their replay of the group
// never touches assignments. ⌘Z / ⇧⌘Z write on the device doing the
// undo / redo only, and only where the key still holds what the other side
// wrote (undo: current == next → prev; redo: current == prev → next). A key
// the user edited since is left alone and reported. Repeating a restore is
// a no-op (the expected value no longer matches), so a double click or a
// retried IPC cannot clobber anything.

function idsOf(v: unknown): string[] | null {
  if (!isObj(v) || !Array.isArray(v.ids)) return null;
  return [...new Set((v.ids as unknown[]).filter((x): x is string => typeof x === 'string' && !!x))];
}

/** Resolve requests against the current assignment file → carry items, or the first error. */
export function carryItems(assignRaw: unknown, reqs: readonly CarryRequest[], alias: Record<string, string>): { ok: true; items: CarryItem[] } | { ok: false; error: string } {
  const f = normalizeLww(assignRaw);
  const items: CarryItem[] = [];
  const seen = new Set<string>();
  for (const r of reqs) {
    if (!isObj(r) || typeof r.key !== 'string' || !CARRY_KEY_RE.test(r.key) || typeof r.from !== 'string' || typeof r.to !== 'string') return { ok: false, error: 'invalid meeting to bring' };
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    const prev = f.entries[r.key]?.v;
    const ids = idsOf(prev);
    if (!ids || !ids.some((id) => resolveAlias(alias, id) === r.from)) return { ok: false, error: 'a meeting to bring is no longer filed under the fork’s parent' };
    const next = { ids: [...new Set(ids.map((id) => (resolveAlias(alias, id) === r.from ? r.to : id)))] };
    items.push({ key: r.key, prev: prev === undefined ? null : prev, next });
  }
  return { ok: true, items };
}

/**
 * The LWW writes that undo (`'undo'`: back to prev) or redo (`'redo'`: to
 * next) a group's carry, given the current assignment file. Keys whose
 * current value is not what the other side wrote are `kept` (a later edit).
 */
export function carryRestore(assignRaw: unknown, items: readonly CarryItem[], dir: 'undo' | 'redo'): { writes: Array<{ key: string; value?: unknown; remove?: boolean }>; kept: string[] } {
  const f = normalizeLww(assignRaw);
  const writes: Array<{ key: string; value?: unknown; remove?: boolean }> = [];
  const kept: string[] = [];
  for (const it of items) {
    const cur = f.entries[it.key]?.v;
    const expect = dir === 'undo' ? it.next : it.prev;
    const want = dir === 'undo' ? it.prev : it.next;
    if (!sameValue(cur, expect)) { if (!sameValue(cur, want)) kept.push(it.key); continue; }
    writes.push(want === null || want === undefined ? { key: it.key, remove: true } : { key: it.key, value: want });
  }
  return { writes, kept };
}

/** The non-undo op an undo chain ends at (undo → … → op), or null. */
export function undoBase(sorted: readonly IntentOp[], id: string): IntentOp | null {
  const byId = new Map(sorted.map((o) => [o.id, o]));
  let cur = byId.get(id), k = 0;
  while (cur && cur.kind === 'undo' && k++ < 1000) cur = byId.get(cur.target);
  return cur ?? null;
}

/** History IPC payload: op list + the replay at an index. */
export interface IntentHistory {
  ops: Array<{ id: string; t: number; kind: string; device: string; reverted: boolean; skipped: boolean; op: IntentOp }>;
  index: number;
  /** The tree + alias map replayed up to `index`. */
  intents: Intent[];
  alias: Record<string, string>;
  canUndo: boolean;
  canRedo: boolean;
}

