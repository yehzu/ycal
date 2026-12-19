// Intent history (T-743). The CURRENT state of the intent tree and the
// meeting assignments is always the two LWW files, intents.json and
// event-intents.json, written exactly as 0.8.58 writes them (@shared/intents).
// This module only adds:
//
//   draft ops  what the intents tab stages (create / fork / rename / move /
//              merge / archive / unarchive / color / reorder). Apply turns
//              them, in order, into ordinary LWW writes (`translateGroup`).
//   merge      A → B is three kinds of LWW write: A archived, `i|A|mergedInto`
//              = B, and A's active children re-parented to B. Event
//              assignments are never rewritten; readers resolve ids through
//              the alias the mergedInto keys form (chains followed).
//   history    one entry per Apply / Settings tree command / undo / redo,
//              appended to this device's own `intent-ops/<deviceId>.json`.
//              Each entry lists every key it changed as {key, prev, next}.
//              History is display + undo only — it never decides the
//              current state, and losing it loses nothing but history.
//   past view  start from the current LWW files and walk back every entry
//              newer than the chosen point, putting `prev` values back
//              (`historyAt`). Best effort: edits not recorded here (older
//              builds, unsynced Macs) are simply not walked back.
//   undo/redo  reverse LWW writes, key by key, only where the key still
//              holds what the entry wrote (undo) / what it replaced (redo);
//              a key edited since is kept and counted (`revertEntry`).
//
// Pure — no I/O, no clock. Tested by tests/intents/history.mjs.

import {
  INTENT_COLORS, aliasCycleIds, aliasIds, applyLwwOps, descendantIds, intentCommandOps, intentsFromFile, isIntentArchived,
  normalizeLww, resolveAlias, stableJson, type Intent, type IntentCommand, type IntentState, type LwwFile, type LwwOp,
} from './intents';

export const INTENT_OPS_DIR = 'intent-ops';
export { aliasIds, resolveAlias };

/** The only key 0.8.58 does not know: `i|<id>|mergedInto` → target id. */
export const mergedKey = (id: string): string => `i|${id}|mergedInto`;
const MERGED_RE = /^i\|(.+)\|mergedInto$/;
const ikey = (id: string, f: string): string => `i|${id}|${f}`;

/** The merge alias formed by the mergedInto keys of intents.json. */
export function aliasFromLww(raw: unknown): Record<string, string> {
  const f = normalizeLww(raw);
  const out: Record<string, string> = {};
  for (const [k, e] of Object.entries(f.entries)) {
    const m = MERGED_RE.exec(k);
    if (m && typeof e.v === 'string' && e.v && e.v !== m[1]) out[m[1]] = e.v;
  }
  return out;
}

/**
 * The canvas's one-click "Resolve" for an alias cycle (concurrent opposite
 * merges): unarchive every id on a cycle — which clears its mergedInto —
 * sent as ONE Apply (one history group).
 */
export function cycleResolveBodies(intentsRaw: unknown): IntentOpBody[] {
  return aliasCycleIds(aliasFromLww(intentsRaw)).map((node) => ({ kind: 'unarchive' as const, node }));
}

// ── draft ops ─────────────────────────────────────────────────────────────

export interface NodeSpec {
  node: string;
  name: string;
  parent: string | null;
  color: string;
  order: number;
  createdAt: number;
}

export type IntentOpBody =
  | ({ kind: 'create' } & NodeSpec)
  | ({ kind: 'fork' } & NodeSpec)
  | { kind: 'rename'; node: string; name: string }
  | { kind: 'move'; node: string; parent: string | null; order?: number }
  | { kind: 'merge'; node: string; into: string }
  | { kind: 'archive'; node: string }
  | { kind: 'unarchive'; node: string }
  | { kind: 'color'; node: string; color: string }
  | { kind: 'reorder'; node: string; order: number }
  | { kind: 'group'; ops: IntentOpBody[] }
  | { kind: 'undo' | 'redo'; target: string };

/** A history entry as the timeline reads it (id + t + its op body). */
export type IntentOp = IntentOpBody & { id: string; t: number };

/**
 * Fork "bring meetings": move `key`'s assignment (`e|<eventId>`, or a whole
 * `s|<recurringEventId>` rule) from intent `from` (the fork's parent) to
 * `to` (the fork). Becomes a plain LWW write to event-intents.json, recorded
 * in the Apply's history entry like any other key.
 */
export interface CarryRequest { key: string; from: string; to: string }
export interface CarryItem { key: string; prev: unknown; next: unknown }
export const CARRY_KEY_RE = /^[es]\|.+/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const sameValue = (a: unknown, b: unknown): boolean => stableJson(a ?? null) === stableJson(b ?? null);

const GROUPABLE = new Set(['create', 'fork', 'rename', 'move', 'merge', 'archive', 'unarchive', 'color', 'reorder']);

/** Shape check for a draft op arriving over IPC (no groups, no undo). */
export function isIntentOpBody(o: unknown): o is IntentOpBody {
  if (!isObj(o) || typeof o.kind !== 'string' || !GROUPABLE.has(o.kind) || typeof o.node !== 'string') return false;
  switch (o.kind) {
    case 'create': case 'fork': return typeof o.name === 'string' && (o.parent === null || o.parent === undefined || typeof o.parent === 'string');
    case 'rename': return typeof o.name === 'string';
    case 'move': return o.parent === null || typeof o.parent === 'string';
    case 'merge': return typeof o.into === 'string';
    case 'color': return typeof o.color === 'string';
    case 'reorder': return typeof o.order === 'number';
    default: return true;
  }
}

// ── draft preview (renderer) ──────────────────────────────────────────────

export interface ReplayNode extends Intent { mergedInto: string | null }
export interface SkippedOp { sub?: number; kind: string; reason: string }
export interface ReplayState {
  nodes: Map<string, ReplayNode>;
  /** merged id → id it was merged into (one hop; use resolveAlias). */
  alias: Record<string, string>;
}

/** The tree an intents.json holds, in the shape the canvas edits. */
export function stateFromLww(raw: unknown): ReplayState {
  const alias = aliasFromLww(raw);
  const nodes = new Map<string, ReplayNode>();
  for (const i of intentsFromFile(raw)) nodes.set(i.id, { ...i, mergedInto: alias[i.id] ?? null });
  return { nodes, alias };
}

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

/** Apply draft ops to a preview state in place; returns what did not apply. */
export function applyBodies(st: ReplayState, bodies: readonly IntentOpBody[], t: number): SkippedOp[] {
  const out: SkippedOp[] = [];
  bodies.forEach((op, k) => applyBody(st, op, t, (kind, reason) => out.push({ sub: k, kind, reason })));
  return out;
}

function applyBody(st: ReplayState, op: IntentOpBody, t: number, skip: (kind: string, reason: string) => void): void {
  const N = st.nodes;
  const no = (reason: string): void => skip(op.kind, reason);
  switch (op.kind) {
    case 'create': case 'fork': {
      if (N.has(op.node)) return no('exists');
      if (op.parent && !N.has(op.parent)) return no('parent missing');
      N.set(op.node, { id: op.node, name: op.name, parent: op.parent ?? null, color: op.color, archived: false, order: op.order, createdAt: op.createdAt, mergedInto: null });
      return;
    }
    case 'rename': { const x = N.get(op.node); if (!x) return no('missing'); x.name = op.name; return; }
    case 'move': {
      const x = N.get(op.node); if (!x) return no('missing');
      if (op.parent !== null) {
        if (!N.has(op.parent)) return no('parent missing');
        if (op.parent === op.node || isUnder(st, op.parent, op.node)) return no('cycle');
      }
      x.parent = op.parent;
      if (typeof op.order === 'number') x.order = op.order;
      return;
    }
    case 'merge': {
      const x = N.get(op.node), y = N.get(op.into);
      if (!x || !y) return no('missing');
      if (op.node === op.into || isUnder(st, op.into, op.node) || resolveAlias(st.alias, op.into) === op.node) return no('cycle');
      if (x.mergedInto) return no('already merged');
      x.archived = true; x.mergedInto = op.into; st.alias[op.node] = op.into;
      let k = 0;
      for (const c of [...N.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
        if (c.parent === op.node && !c.archived) { c.parent = op.into; c.order = t + (++k); }
      }
      return;
    }
    case 'archive': case 'unarchive': {
      const x = N.get(op.node); if (!x) return no('missing');
      x.archived = op.kind === 'archive';
      if (op.kind === 'unarchive' && x.mergedInto) { x.mergedInto = null; delete st.alias[op.node]; }
      return;
    }
    case 'color': { const x = N.get(op.node); if (!x) return no('missing'); x.color = op.color; return; }
    case 'reorder': { const x = N.get(op.node); if (!x) return no('missing'); x.order = op.order; return; }
    case 'group': op.ops.forEach((o) => applyBody(st, o, t, skip)); return;
    default: return;
  }
}

/** Visible intents (named nodes). */
export function replayIntents(st: ReplayState): Intent[] {
  const out: Intent[] = [];
  for (const n of st.nodes.values()) {
    if (!n.name.trim()) continue;
    const { mergedInto: _m, ...i } = n;
    out.push({ ...i });
  }
  return out;
}

// ── Apply: draft → LWW writes ─────────────────────────────────────────────

type Tx = { ok: true; intents: LwwFile } | { ok: false; error: string };

/** The LWW ops one draft op becomes, validated against `intents` (the file so far). */
function bodyOps(intents: LwwFile, b: IntentOpBody, now: number): { ok: true; ops: LwwOp[] } | { ok: false; error: string } {
  const st: IntentState = { intents, assign: { version: 1, entries: {}, updatedAt: 0 } };
  const cmd = (c: IntentCommand) => {
    const r = intentCommandOps(st, c, now);
    return r.ok ? { ok: true as const, ops: r.intentOps } : r;
  };
  const override = (ops: LwwOp[], field: string, value: unknown): LwwOp[] =>
    ops.map((o) => (o.key.endsWith(`|${field}`) ? { ...o, value } : o));
  switch (b.kind) {
    case 'create': case 'fork': {
      const r = cmd({ type: 'create', id: b.node, name: b.name, parent: b.parent ?? null, color: b.color });
      if (!r.ok) return r;
      let ops = r.ops;
      if (Number.isFinite(b.order)) ops = override(ops, 'order', b.order);
      if (Number.isFinite(b.createdAt) && b.createdAt > 0) ops = override(ops, 'createdAt', b.createdAt);
      return { ok: true, ops };
    }
    case 'rename': return cmd({ type: 'rename', id: b.node, name: b.name });
    case 'move': {
      const r = cmd({ type: 'move', id: b.node, parent: b.parent });
      if (!r.ok) return r;
      return { ok: true, ops: typeof b.order === 'number' && Number.isFinite(b.order) ? override(r.ops, 'order', b.order) : r.ops };
    }
    case 'color': return cmd({ type: 'color', id: b.node, color: b.color });
    case 'reorder': return cmd({ type: 'reorder', id: b.node, order: b.order });
    case 'archive': return cmd({ type: 'archive', id: b.node, archived: true });
    // Unarchive of a merged intent unmerges it (clears mergedInto) — the
    // same command Settings sends, so both places behave alike.
    case 'unarchive': return cmd({ type: 'archive', id: b.node, archived: false });
    case 'merge': {
      const all = intentsFromFile(intents);
      const byId = new Map(all.map((i) => [i.id, i]));
      const alias = aliasFromLww(intents);
      if (!byId.has(b.node) || !byId.has(b.into)) return { ok: false, error: 'intent not found' };
      if (b.node === b.into || descendantIds(all, b.node).includes(b.into) || resolveAlias(alias, b.into) === b.node) return { ok: false, error: 'cannot merge an intent into itself' };
      if (alias[b.node]) return { ok: false, error: 'already merged' };
      if (isIntentArchived(all, b.into)) return { ok: false, error: 'merge target is archived' };
      const ops: LwwOp[] = [{ key: ikey(b.node, 'archived'), value: true }, { key: mergedKey(b.node), value: b.into }];
      let k = 0;
      for (const c of [...all].sort((x, y) => (x.id < y.id ? -1 : 1))) {
        if (c.parent === b.node && !c.archived) {
          ops.push({ key: ikey(c.id, 'parent'), value: b.into }, { key: ikey(c.id, 'order'), value: now + (++k) });
        }
      }
      return { ok: true, ops };
    }
    default: return { ok: false, error: 'invalid op in batch' };
  }
}

/** Draft ops → LWW writes on intents.json, in order. Refused whole on the first error. */
export function translateGroup(intentsRaw: unknown, bodies: readonly IntentOpBody[], now: number): Tx {
  let intents = normalizeLww(intentsRaw);
  for (let k = 0; k < bodies.length; k++) {
    const b = bodies[k];
    const flat = b.kind === 'group' ? b.ops : [b];
    for (const f of flat) {
      const r = bodyOps(intents, f, now);
      if (!r.ok) return { ok: false, error: `cannot apply #${k + 1} ${f.kind}: ${r.error}` };
      intents = applyLwwOps(intents, r.ops, now);
    }
  }
  return { ok: true, intents };
}

/** Resolve fork carry requests against the assignments → {key, prev, next}, or the first error. */
export function carryItems(assignRaw: unknown, reqs: readonly CarryRequest[], alias: Record<string, string>): { ok: true; items: CarryItem[] } | { ok: false; error: string } {
  const f = normalizeLww(assignRaw);
  const items: CarryItem[] = [];
  const seen = new Set<string>();
  for (const r of reqs) {
    if (!isObj(r) || typeof r.key !== 'string' || !CARRY_KEY_RE.test(r.key) || typeof r.from !== 'string' || typeof r.to !== 'string') return { ok: false, error: 'invalid meeting to bring' };
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    const prev = f.entries[r.key]?.v;
    const ids = isObj(prev) && Array.isArray(prev.ids) ? [...new Set((prev.ids as unknown[]).filter((x): x is string => typeof x === 'string' && !!x))] : null;
    if (!ids || !ids.some((id) => resolveAlias(alias, id) === r.from)) return { ok: false, error: 'a meeting to bring is no longer filed under the fork’s parent' };
    items.push({ key: r.key, prev: prev ?? null, next: { ids: [...new Set(ids.map((id) => (resolveAlias(alias, id) === r.from ? r.to : id)))] } });
  }
  return { ok: true, items };
}

// ── history entries ───────────────────────────────────────────────────────

/** One key an entry changed. `f`: which file. `prev` / `next` absent = no value. */
export interface HistoryChange { f: 'i' | 'a'; key: string; prev?: unknown; next?: unknown }

export interface HistoryEntry {
  /** `<deviceId>:<seq>` — seq never reused on a device. */
  id: string;
  /** Wall-clock ms on the authoring Mac (ordering for display only). */
  t: number;
  kind: 'group' | 'command' | 'undo' | 'redo';
  /** What the user did (group: the draft; command: one op). */
  ops?: IntentOpBody[];
  /** undo / redo: the entry reverted / re-applied. */
  target?: string;
  changes: HistoryChange[];
  /** undo / redo: keys kept because they were edited since. */
  kept?: number;
}

export interface HistoryFile { version: 2; device: string; entries: HistoryEntry[] }

export function parseEntryId(id: string): { device: string; seq: number } {
  const k = id.lastIndexOf(':');
  const s = k < 0 ? '' : id.slice(k + 1);
  return { device: k < 0 ? id : id.slice(0, k), seq: /^\d+$/.test(s) ? Number(s) : 0 };
}

function validEntry(e: unknown): e is HistoryEntry {
  if (!isObj(e) || typeof e.id !== 'string' || typeof e.t !== 'number' || !Number.isFinite(e.t)) return false;
  if (!['group', 'command', 'undo', 'redo'].includes(e.kind as string)) return false;
  if (!Array.isArray(e.changes) || !e.changes.every((c) => isObj(c) && (c.f === 'i' || c.f === 'a') && typeof c.key === 'string')) return false;
  if ((e.kind === 'undo' || e.kind === 'redo') && typeof e.target !== 'string') return false;
  return true;
}

/** Tolerant parse of one device's history file; anything else (old formats, garbage) → null. */
export function parseHistoryFile(body: string | null | undefined): HistoryFile | null {
  if (!body) return null;
  let j: unknown;
  try { j = JSON.parse(body); } catch { return null; }
  if (!isObj(j) || j.version !== 2 || !Array.isArray(j.entries)) return null;
  return { version: 2, device: typeof j.device === 'string' ? j.device : '', entries: j.entries.filter(validEntry) };
}

export function serializeHistoryFile(f: HistoryFile): string {
  return JSON.stringify(f, null, 1);
}

export function compareEntries(a: HistoryEntry, b: HistoryEntry): number {
  if (a.t !== b.t) return a.t - b.t;
  const pa = parseEntryId(a.id), pb = parseEntryId(b.id);
  if (pa.device !== pb.device) return pa.device < pb.device ? -1 : 1;
  return pa.seq - pb.seq;
}

/** Union of every device's entries, deduped by id, sorted by (t, device, seq). */
export function unionEntries(lists: ReadonlyArray<readonly HistoryEntry[]>): HistoryEntry[] {
  const byId = new Map<string, HistoryEntry>();
  for (const l of lists) for (const e of l) if (!byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()].sort(compareEntries);
}

export function nextEntrySeq(entries: readonly HistoryEntry[], device: string): number {
  let m = 0;
  for (const e of entries) { const p = parseEntryId(e.id); if (p.device === device) m = Math.max(m, p.seq); }
  return m + 1;
}

const valOf = (f: LwwFile, key: string): unknown => f.entries[key]?.v;

/** {key, prev, next} for every key in `keys` whose value moved from `before` to `after`. */
export function diffChanges(file: 'i' | 'a', before: LwwFile, after: LwwFile, keys: Iterable<string>): HistoryChange[] {
  const out: HistoryChange[] = [];
  for (const key of new Set(keys)) {
    const p = valOf(before, key), n = valOf(after, key);
    const pIn = before.entries[key]?.v !== undefined, nIn = after.entries[key]?.v !== undefined;
    if (pIn === nIn && sameValue(p, n)) continue;
    out.push({ f: file, key, ...(pIn ? { prev: p } : {}), ...(nIn ? { next: n } : {}) });
  }
  return out;
}

/** Keys an LWW write touched (entries whose clock moved). */
export function touchedKeys(before: LwwFile, after: LwwFile): string[] {
  return Object.keys(after.entries).filter((k) => before.entries[k]?.c !== after.entries[k].c);
}

/**
 * THIS device's undo / redo stacks (own entries in seq order): an Apply or
 * command pushes onto `done` and clears `redo`; an undo moves its target to
 * `redo`; a redo moves it back.
 */
export function undoStacks(entries: readonly HistoryEntry[], device: string): { done: string[]; redo: string[] } {
  const own = entries.filter((e) => parseEntryId(e.id).device === device).sort((a, b) => parseEntryId(a.id).seq - parseEntryId(b.id).seq);
  let done: string[] = [], redo: string[] = [];
  for (const e of own) {
    if (e.kind === 'group' || e.kind === 'command') { done.push(e.id); redo = []; }
    else if (e.kind === 'undo') { done = done.filter((x) => x !== e.target); redo.push(e.target!); }
    else { redo = redo.filter((x) => x !== e.target); done.push(e.target!); }
  }
  return { done, redo };
}

/** Entries currently undone (their newest undo / redo, in display order, is an undo). */
export function undoneSet(entries: readonly HistoryEntry[]): Set<string> {
  const last = new Map<string, string>();
  for (const e of entries) if ((e.kind === 'undo' || e.kind === 'redo') && e.target) last.set(e.target, e.kind);
  return new Set([...last].filter(([, k]) => k === 'undo').map(([id]) => id));
}

/**
 * The changes undo / redo works on. A node the entry CREATED is not
 * un-created (its keys tombstoned) but archived: undo writes archived=true,
 * redo archived=false — the intent keeps its id, meetings filed under it
 * stay filed, and older builds see an ordinary archive.
 */
export function revertibleChanges(e: HistoryEntry): HistoryChange[] {
  const created = new Set<string>();
  for (const c of e.changes) {
    const m = /^i\|(.+)\|name$/.exec(c.key);
    if (c.f === 'i' && m && !('prev' in c)) created.add(m[1]);
  }
  if (!created.size) return e.changes;
  const out = e.changes.filter((c) => { const m = /^i\|(.+)\|[^|]+$/.exec(c.key); return !(c.f === 'i' && m && created.has(m[1])); });
  for (const id of created) out.push({ f: 'i', key: ikey(id, 'archived'), prev: true, next: false });
  return out;
}

export interface RevertResult {
  intents: LwwFile;
  assign: LwwFile;
  /** What was written, as {key, prev: value before, next: value written}. */
  applied: HistoryChange[];
  /** Keys left alone because they were edited since. */
  kept: HistoryChange[];
}

/**
 * Undo (`dir='undo'`: next → prev) or redo (`'redo'`: prev → next) an
 * entry's changes on the current files: a key is written only while it
 * still holds the value the other direction left; a key already at the
 * wanted value is skipped silently; anything else was edited since → kept.
 */
export function revertEntry(intentsRaw: unknown, assignRaw: unknown, changes: readonly HistoryChange[], dir: 'undo' | 'redo', now: number): RevertResult {
  const files = { i: normalizeLww(intentsRaw), a: normalizeLww(assignRaw) };
  const ops: Record<'i' | 'a', LwwOp[]> = { i: [], a: [] };
  const applied: HistoryChange[] = [], kept: HistoryChange[] = [];
  const list = dir === 'undo' ? [...changes].reverse() : [...changes];
  for (const c of list) {
    const f = files[c.f];
    const cur = f.entries[c.key]?.v;
    const expect = dir === 'undo' ? c.next : c.prev;
    const want = dir === 'undo' ? c.prev : c.next;
    if (!sameValue(cur, expect)) { if (!sameValue(cur, want)) kept.push(c); continue; }
    if (sameValue(cur, want)) continue;
    ops[c.f].push(want === undefined ? { key: c.key, remove: true } : { key: c.key, value: want });
    applied.push({ f: c.f, key: c.key, ...(cur !== undefined ? { prev: cur } : {}), ...(want !== undefined ? { next: want } : {}) });
  }
  return { intents: applyLwwOps(files.i, ops.i, now), assign: applyLwwOps(files.a, ops.a, now), applied, kept };
}

/** The toast text for keys an undo / redo kept (also asserted by the tests). */
export function keptNotice(kept: readonly HistoryChange[]): string | undefined {
  if (!kept.length) return undefined;
  const meetings = kept.filter((c) => c.f === 'a').length, fields = kept.length - meetings;
  const parts: string[] = [];
  if (fields) parts.push(`${fields} field${fields === 1 ? '' : 's'}`);
  if (meetings) parts.push(`${meetings} meeting${meetings === 1 ? '' : 's'}`);
  return `${parts.join(' and ')} kept — changed again since`;
}

/**
 * Undo of a create archives the node; children another Mac added under it
 * since are hidden with it. Count them (active, not created by `entry`) so
 * the toast can say so.
 */
export function hiddenChildrenCount(intentsAfter: unknown, entry: HistoryEntry, applied: readonly HistoryChange[]): number {
  const archivedNow = applied.filter((c) => c.f === 'i' && c.next === true && /\|archived$/.test(c.key)).map((c) => c.key.slice(2, -'|archived'.length));
  if (!archivedNow.length) return 0;
  const own = new Set<string>();
  for (const c of entry.changes) { const m = /^i\|(.+)\|name$/.exec(c.key); if (c.f === 'i' && m && !('prev' in c)) own.add(m[1]); }
  const all = intentsFromFile(intentsAfter);
  const hidden = new Set<string>();
  for (const id of archivedNow) for (const d of descendantIds(all, id)) {
    const x = all.find((i) => i.id === d);
    if (x && !x.archived && !own.has(d)) hidden.add(d);
  }
  return hidden.size;
}

/** Toast text for {@link hiddenChildrenCount} (also asserted by the tests). */
export function hiddenChildrenNotice(n: number): string | undefined {
  return n > 0 ? `${n} more child intent${n === 1 ? '' : 's'} archived with it` : undefined;
}

/**
 * The files as they were just after entry `idx` of the sorted `entries`
 * (-1 = before all of them): the current files with every later entry's
 * changes walked back (`prev` restored). Display only — never written.
 */
export function historyAt(intentsRaw: unknown, assignRaw: unknown, entries: readonly HistoryEntry[], idx: number): { intents: LwwFile; assign: LwwFile } {
  const files = { i: { ...normalizeLww(intentsRaw).entries }, a: { ...normalizeLww(assignRaw).entries } };
  for (let j = entries.length - 1; j > idx; j--) {
    const cs = entries[j].changes;
    for (let k = cs.length - 1; k >= 0; k--) {
      const c = cs[k];
      const m = files[c.f];
      if ('prev' in c && c.prev !== undefined) m[c.key] = { c: 0, v: c.prev };
      else delete m[c.key];
    }
  }
  return { intents: { version: 1, entries: files.i, updatedAt: 0 }, assign: { version: 1, entries: files.a, updatedAt: 0 } };
}

/** The history entry as a timeline op (id, t and the body it shows). */
export function entryOp(e: HistoryEntry): IntentOp {
  if (e.kind === 'undo' || e.kind === 'redo') return { kind: e.kind, target: e.target ?? '', id: e.id, t: e.t };
  const ops = e.ops ?? [];
  if (e.kind === 'command' && ops.length === 1) return { ...ops[0], id: e.id, t: e.t } as IntentOp;
  return { kind: 'group', ops, id: e.id, t: e.t };
}

/** The draft op a Settings tree command amounts to (for the timeline), or null. */
export function commandBody(cmd: IntentCommand, after: LwwFile): IntentOpBody | null {
  const v = (id: string, f: string): unknown => after.entries[ikey(id, f)]?.v;
  switch (cmd.type) {
    case 'create': return {
      kind: 'create', node: cmd.id, name: String(v(cmd.id, 'name') ?? cmd.name), parent: cmd.parent ?? null,
      color: String(v(cmd.id, 'color') ?? INTENT_COLORS[0]), order: Number(v(cmd.id, 'order') ?? 0), createdAt: Number(v(cmd.id, 'createdAt') ?? 0),
    };
    case 'rename': return { kind: 'rename', node: cmd.id, name: String(v(cmd.id, 'name') ?? cmd.name) };
    case 'move': return { kind: 'move', node: cmd.id, parent: cmd.parent ?? null };
    case 'color': return { kind: 'color', node: cmd.id, color: cmd.color };
    case 'archive': return { kind: cmd.archived ? 'archive' : 'unarchive', node: cmd.id };
    case 'reorder': return { kind: 'reorder', node: cmd.id, order: cmd.order };
    default: return null;
  }
}

/** History IPC payload: entries (sorted) + the current files they walk back from. */
export interface IntentHistory {
  entries: HistoryEntry[];
  intents: LwwFile;
  assign: LwwFile;
  canUndo: boolean;
  canRedo: boolean;
}
