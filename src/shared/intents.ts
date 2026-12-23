// Intents — what a meeting was FOR. A tree (any depth) of named,
// coloured intents, plus a per-event assignment (0..n intent ids, or an
// explicit "none"), plus a per-series rule so confirming one instance of a
// recurring meeting files the others.
//
// Two cloudStore files (CLOUD_FILES), both riding the same two whole-file
// last-writer-wins channels as meeting-notes.json (iCloud Drive + Drive
// appdata), so both are merged PER ENTRY with clocks — never overwritten
// wholesale (CLAUDE.md invariant #11; same shape as @shared/notesOverlayMerge):
//
//   intents.json        key `i|<intentId>|<field>` — one key per FIELD of an
//                       intent (name / parent / color / archived / order /
//                       createdAt / goal / description / format /
//                       splitHint), so a rename on one
//                       Mac and a move on the other both survive. goal and
//                       description (0.8.61) are optional text keys; older
//                       versions ignore them on read and keep them on merge.
//   event-intents.json  key `e|<eventId>`  → { ids } | { none: true }
//                       key `s|<seriesId>` → { ids }   (recurringEventId)
//                       key `m|inboxFrom`  → ms        (Backfill 14 days)
//
// Every entry is `{ c: clock, v?: value }`; a clock without a value is a
// deletion (unassign). Higher clock wins; equal clocks break on the entry's
// serialization so either merge order converges. Main is the only stamper:
// the renderer and the CLI send IntentCommands, main turns them into ops
// against its authoritative copy (src/main/intentsStore.ts).
//
// Nothing here ever writes to Google Calendar (OAuth stays read-only).
//
// Pure — no I/O, no clock. Tested by tests/intents/check.mjs.

export const INTENTS_FILE = 'intents.json';
export const EVENT_INTENTS_FILE = 'event-intents.json';
export const INTENT_MAX_GUESSES = 3;
/** "Just ended" — the red dot on a row and on the calendar event. */
export const INTENT_FRESH_MS = 3 * 60 * 60 * 1000;
/** Backfill reach. */
export const INTENT_BACKFILL_DAYS = 14;

export const INTENT_COLORS = [
  '#4a6fa5', '#3f7f9e', '#c07a2e', '#6d5fa3', '#9a4f6a',
  '#5f8a55', '#4f9273', '#7d8a3a', '#b0605a', '#8a6d4f',
];

// ── generic per-entry LWW file ─────────────────────────────────────────────

export interface LwwEntry { c: number; v?: unknown }
export interface LwwFile { version: 1; entries: Record<string, LwwEntry>; updatedAt: number }
export interface LwwOp { key: string; value?: unknown; remove?: boolean }

export const emptyLww = (): LwwFile => ({ version: 1, entries: {}, updatedAt: 0 });

/** Deterministic serialization (sorted keys). */
export function stableJson(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Coerce anything parsed off disk / the network into a file shape. */
export function normalizeLww(raw: unknown): LwwFile {
  const r = (raw && typeof raw === 'object') ? raw as Partial<LwwFile> : {};
  const src = (r.entries && typeof r.entries === 'object') ? r.entries : {};
  const entries: Record<string, LwwEntry> = {};
  for (const [k, e] of Object.entries(src as Record<string, unknown>)) {
    if (!e || typeof e !== 'object') continue;
    const c = (e as LwwEntry).c;
    if (typeof c !== 'number' || !Number.isFinite(c)) continue;
    const v = (e as LwwEntry).v;
    entries[k] = v === undefined ? { c } : { c, v };
  }
  return {
    version: 1,
    entries,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
  };
}

function pick(a: LwwEntry, b: LwwEntry): LwwEntry {
  if (a.c !== b.c) return a.c > b.c ? a : b;
  return stableJson(a) >= stableJson(b) ? a : b;
}

/** Union two files entry by entry. Commutative, associative, idempotent. */
export function mergeLww(aRaw: unknown, bRaw: unknown): LwwFile {
  const a = normalizeLww(aRaw);
  const b = normalizeLww(bRaw);
  const entries: Record<string, LwwEntry> = { ...a.entries };
  for (const [k, eb] of Object.entries(b.entries)) {
    const ea = entries[k];
    entries[k] = ea ? pick(ea, eb) : eb;
  }
  return { version: 1, entries, updatedAt: Math.max(a.updatedAt, b.updatedAt) };
}

/**
 * Stamp ops: each touched key gets a clock ≥ now and strictly after the
 * clock it had (a peer's skewed-ahead clock can't make a fresh edit lose).
 */
export function applyLwwOps(raw: unknown, ops: readonly LwwOp[], now: number): LwwFile {
  const base = normalizeLww(raw);
  if (ops.length === 0) return base;
  const entries = { ...base.entries };
  let stamped = 0;
  for (const op of ops) {
    const prev = entries[op.key]?.c ?? 0;
    const c = Math.max(now, prev + 1);
    stamped = Math.max(stamped, c);
    entries[op.key] = op.remove || op.value === undefined ? { c } : { c, v: op.value };
  }
  return { version: 1, entries, updatedAt: Math.max(base.updatedAt, stamped) };
}

/** Content signature (ignores updatedAt) for change detection. */
export function lwwSignature(f: LwwFile): string {
  return stableJson(normalizeLww(f).entries);
}

const val = (f: LwwFile, key: string): unknown => f.entries[key]?.v;

// Cheap view for hot read paths: an already-shaped file is used as is.
const asLww = (raw: unknown): LwwFile =>
  (raw && typeof raw === 'object' && (raw as LwwFile).entries && typeof (raw as LwwFile).entries === 'object')
    ? raw as LwwFile : normalizeLww(raw);

// ── the intent tree ────────────────────────────────────────────────────────

export interface Intent {
  id: string;
  name: string;
  parent: string | null;
  color: string;
  archived: boolean;
  order: number;
  createdAt: number;
  /** One line: what this intent is trying to achieve. Absent when empty. */
  goal?: string;
  /** Free text, multi-line: background for the summary prompt. Absent when empty. */
  description?: string;
  /** A format (a standup, a review), not a goal: its meetings' notes are split by intent (@shared/intentSegments). */
  format?: true;
  /** What belongs here, for splitting format meetings' notes ONLY: never in the summary prompt (buildIntentPromptBlock). */
  splitHint?: string;
}

type TextField = 'goal' | 'description' | 'splitHint';
/** A text field as read from a synced file: same cleaning, cap and placeholder rule as a write. */
function readText(v: unknown, field: TextField): string {
  if (typeof v !== 'string') return '';
  const t = (field === 'goal' ? cleanName(v) : cleanText(v)).slice(0, TEXT_MAX[field]).trim();
  return PLACEHOLDER_RE.test(t) ? '' : t;
}

/** Text fields (0.8.61): not written by create, so a create stays byte-identical to 0.8.58. */
export const INTENT_GOAL_MAX = 200;
export const INTENT_DESCRIPTION_MAX = 2000;
export const INTENT_SPLIT_HINT_MAX = 500;
const TEXT_MAX: Record<TextField, number> = { goal: INTENT_GOAL_MAX, description: INTENT_DESCRIPTION_MAX, splitHint: INTENT_SPLIT_HINT_MAX };
const tkey = (id: string, field: TextField): string => `i|${id}|${field}`;
/** Optional like goal / description: older versions keep it on merge and ignore it on read. */
const fkey = (id: string): string => `i|${id}|format`;

const FIELDS = ['name', 'parent', 'color', 'archived', 'order', 'createdAt'] as const;
const ikey = (id: string, field: (typeof FIELDS)[number]): string => `i|${id}|${field}`;

/** Every intent in the file (archived included), parents fixed up. */
export function intentsFromFile(raw: unknown): Intent[] {
  const f = normalizeLww(raw);
  const ids = new Set<string>();
  for (const k of Object.keys(f.entries)) {
    const m = /^i\|(.+)\|(name|parent|color|archived|order|createdAt)$/.exec(k);
    if (m) ids.add(m[1]);
  }
  const out: Intent[] = [];
  for (const id of ids) {
    const name = val(f, ikey(id, 'name'));
    if (typeof name !== 'string' || !name.trim()) continue;
    const parent = val(f, ikey(id, 'parent'));
    const color = val(f, ikey(id, 'color'));
    const order = val(f, ikey(id, 'order'));
    const createdAt = val(f, ikey(id, 'createdAt'));
    // Synced values are re-checked on read with the write rules (another
    // Mac, or a hand-edited file, may carry anything): over-long text is
    // cut to the limit, text with a __PLACEHOLDER__ is dropped.
    const goal = readText(val(f, tkey(id, 'goal')), 'goal');
    const description = readText(val(f, tkey(id, 'description')), 'description');
    const splitHint = readText(val(f, tkey(id, 'splitHint')), 'splitHint');
    out.push({
      id,
      name,
      parent: typeof parent === 'string' && parent ? parent : null,
      color: typeof color === 'string' && color ? color : INTENT_COLORS[0],
      archived: val(f, ikey(id, 'archived')) === true,
      order: typeof order === 'number' ? order : 0,
      createdAt: typeof createdAt === 'number' ? createdAt : 0,
      ...(goal ? { goal } : {}),
      ...(description ? { description } : {}),
      ...(val(f, fkey(id)) === true ? { format: true as const } : {}),
      ...(splitHint ? { splitHint } : {}),
    });
  }
  // A parent that vanished, or a cycle (concurrent moves on two Macs),
  // makes the node a root rather than hiding it.
  const byId = new Map(out.map((i) => [i.id, i]));
  for (const i of out) {
    if (i.parent && !byId.has(i.parent)) i.parent = null;
  }
  for (const i of out) {
    const seen = new Set<string>([i.id]);
    let p = i.parent;
    while (p) {
      if (seen.has(p)) { i.parent = null; break; }
      seen.add(p);
      p = byId.get(p)?.parent ?? null;
    }
  }
  return out.sort(compareIntents);
}

export function compareIntents(a: Intent, b: Intent): number {
  return a.order - b.order || a.createdAt - b.createdAt || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1);
}

export function intentChildren(intents: readonly Intent[], parent: string | null): Intent[] {
  return intents.filter((i) => i.parent === parent).sort(compareIntents);
}

/** Depth of a node: a root is 1. */
export function intentDepth(intents: readonly Intent[], id: string): number {
  const byId = new Map(intents.map((i) => [i.id, i]));
  let d = 0;
  let cur: string | null = id;
  const seen = new Set<string>();
  while (cur && byId.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    d++;
    cur = byId.get(cur)!.parent;
  }
  return d;
}

/** Levels in the subtree rooted at id (a leaf is 1). */
export function subtreeHeight(intents: readonly Intent[], id: string): number {
  const kids = intents.filter((i) => i.parent === id);
  return 1 + kids.reduce((m, k) => Math.max(m, subtreeHeight(intents, k.id)), 0);
}

export function descendantIds(intents: readonly Intent[], id: string): string[] {
  const out: string[] = [];
  const walk = (p: string): void => {
    for (const k of intents) if (k.parent === p && !out.includes(k.id)) { out.push(k.id); walk(k.id); }
  };
  walk(id);
  return out;
}

export function ancestorIds(intents: readonly Intent[], id: string): string[] {
  const byId = new Map(intents.map((i) => [i.id, i]));
  const out: string[] = [];
  let p = byId.get(id)?.parent ?? null;
  while (p && byId.has(p) && !out.includes(p)) { out.push(p); p = byId.get(p)!.parent; }
  return out.reverse();
}

/** "Work › AI-centric SDLC › Agent pipeline". */
export function intentPath(intents: readonly Intent[], id: string, sep = ' › '): string {
  const byId = new Map(intents.map((i) => [i.id, i]));
  return [...ancestorIds(intents, id), id].map((x) => byId.get(x)?.name ?? '').filter(Boolean).join(sep);
}

/** Archived itself or under an archived ancestor. */
export function isIntentArchived(intents: readonly Intent[], id: string): boolean {
  const byId = new Map(intents.map((i) => [i.id, i]));
  if (!byId.has(id)) return true;
  return [id, ...ancestorIds(intents, id)].some((x) => byId.get(x)?.archived);
}

export function activeIntents(intents: readonly Intent[]): Intent[] {
  return intents.filter((i) => !isIntentArchived(intents, i.id));
}

/** Depth-first order (parents before children) for lists and pickers. */
export function flattenIntentTree(intents: readonly Intent[]): Array<Intent & { depth: number }> {
  const out: Array<Intent & { depth: number }> = [];
  const walk = (parent: string | null, depth: number): void => {
    for (const i of intentChildren(intents, parent)) { out.push({ ...i, depth }); walk(i.id, depth + 1); }
  };
  walk(null, 1);
  return out;
}

/** When the first intent was created (archived ones count); null = none yet. */
export function firstIntentAt(intents: readonly Intent[]): number | null {
  const ts = intents.map((i) => i.createdAt).filter((t) => t > 0);
  return ts.length ? Math.min(...ts) : null;
}

// ── assignments ────────────────────────────────────────────────────────────

export type EventIntentValue = { ids: string[] } | { none: true };

export type ResolvedAssignment =
  | { state: 'filed'; ids: string[]; via: 'event' | 'series' }
  | { state: 'none' }
  | { state: 'unfiled' };

const ekey = (eventId: string): string => `e|${eventId}`;
const skey = (seriesId: string): string => `s|${seriesId}`;
const INBOX_FROM_KEY = 'm|inboxFrom';

function readIds(v: unknown): string[] | null {
  if (!v || typeof v !== 'object') return null;
  const ids = (v as { ids?: unknown }).ids;
  if (!Array.isArray(ids)) return null;
  return [...new Set(ids.filter((x): x is string => typeof x === 'string' && !!x))];
}

/** Merge aliases (`i|<id>|mergedInto` keys): merged id → the id it was merged into. */
export type IntentAlias = Readonly<Record<string, string>>;

/**
 * Resolve an id through the alias map (chains followed). Ids on an alias
 * CYCLE (two Macs merged A→B and B→A concurrently) count as NOT merged:
 * a cycle id resolves to itself, and a chain leading into a cycle stops at
 * the first cycle id — never "swapped" onto the other side of the cycle.
 */
export function resolveAlias(alias: IntentAlias | null | undefined, id: string): string {
  if (!alias) return id;
  const path: string[] = [id];
  const at = new Map<string, number>([[id, 0]]);
  let cur = id;
  while (alias[cur] !== undefined) {
    const n = alias[cur];
    const k = at.get(n);
    if (k !== undefined) return path[k]; // n starts the cycle this walk entered
    at.set(n, path.length);
    path.push(n);
    cur = n;
  }
  return cur;
}

/** Ids that sit on an alias cycle (treated as not merged; the canvas offers Resolve). */
export function aliasCycleIds(alias: IntentAlias | null | undefined): string[] {
  if (!alias) return [];
  const out = new Set<string>();
  for (const start of Object.keys(alias)) {
    const seen = new Set<string>();
    let cur: string | undefined = start;
    while (cur !== undefined && !seen.has(cur)) { seen.add(cur); cur = alias[cur]; }
    if (cur === start) for (const x of seen) out.add(x);
  }
  return [...out].sort();
}

/** Assignment ids mapped through the alias, deduped, order kept. */
export function aliasIds(ids: readonly string[], alias: IntentAlias | null | undefined): string[] {
  if (!alias || !Object.keys(alias).length) return [...ids];
  return [...new Set(ids.map((id) => resolveAlias(alias, id)))];
}

/**
 * Effective assignment of one event: its own entry wins (including an
 * explicit empty one — the user un-filed this instance); else the series
 * rule; else unfiled. Ids go through the merge alias (an event filed under
 * a merged intent counts for its target); event-intents.json itself is
 * never rewritten.
 */
export function resolveAssignment(
  raw: unknown, eventId: string, seriesId?: string | null, alias?: IntentAlias | null,
): ResolvedAssignment {
  const f = asLww(raw);
  const own = val(f, ekey(eventId));
  if (own && typeof own === 'object') {
    if ((own as { none?: unknown }).none === true) return { state: 'none' };
    const ids = readIds(own);
    if (ids) return ids.length ? { state: 'filed', ids: aliasIds(ids, alias), via: 'event' } : { state: 'unfiled' };
  }
  if (seriesId) {
    const ids = readIds(val(f, skey(seriesId)));
    if (ids && ids.length) return { state: 'filed', ids: aliasIds(ids, alias), via: 'series' };
  }
  return { state: 'unfiled' };
}

/** The series rule's intent ids (through the alias when given), or null when the series has none. */
export function seriesRule(raw: unknown, seriesId: string, alias?: IntentAlias | null): string[] | null {
  const ids = readIds(val(asLww(raw), skey(seriesId)));
  return ids && ids.length ? aliasIds(ids, alias) : null;
}

/** Backfill marker: events ending after this also enter the inbox. */
export function inboxFromMarker(raw: unknown): number | null {
  const v = val(normalizeLww(raw), INBOX_FROM_KEY);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Events that ENDED after this moment enter the inbox. null = no intents. */
export function inboxSince(intentsRaw: unknown, assignRaw: unknown): number | null {
  const first = firstIntentAt(intentsFromFile(intentsRaw));
  if (first === null) return null;
  const bf = inboxFromMarker(assignRaw);
  return bf !== null ? Math.min(first, bf) : first;
}

// ── commands (renderer / CLI → main) ───────────────────────────────────────

export type IntentCommand =
  | { type: 'create'; id: string; name: string; parent: string | null; color?: string }
  | { type: 'rename'; id: string; name: string }
  | { type: 'move'; id: string; parent: string | null }
  | { type: 'color'; id: string; color: string }
  | { type: 'archive'; id: string; archived: boolean }
  | { type: 'reorder'; id: string; order: number }
  | { type: 'goal'; id: string; goal: string }
  | { type: 'description'; id: string; description: string }
  | { type: 'format'; id: string; format: boolean }
  | { type: 'splitHint'; id: string; splitHint: string }
  | { type: 'assign'; eventId: string; seriesId?: string | null; ids: string[] }
  | { type: 'none'; eventId: string }
  | { type: 'clear'; eventId: string }
  | { type: 'backfill'; from: number };

export interface IntentState {
  intents: LwwFile;
  assign: LwwFile;
  /** Merge aliases from intents.json's mergedInto keys (merged id → target); readers resolve chains. */
  alias?: Record<string, string>;
}

export type IntentCommandResult =
  | { ok: true; intentOps: LwwOp[]; assignOps: LwwOp[] }
  | { ok: false; error: string };

const MAX_NAME = 80;
const cleanName = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
// A name is substituted into the summary prompt; a template placeholder in
// it (e.g. __TRANSCRIPT__) would be expanded by post-meet.sh.
const PLACEHOLDER_RE = /__[A-Z][A-Z0-9_]*__/;
// Multi-line text: normalise newlines, trim each line's end and the whole.
const cleanText = (s: unknown): string => (typeof s === 'string'
  ? s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim()
  : '');
const isColor = (s: unknown): s is string => typeof s === 'string' && /^#[0-9a-fA-F]{6}$/.test(s);

/** The ops a command turns into, validated against the current state. */
export function intentCommandOps(state: IntentState, cmd: IntentCommand, now: number): IntentCommandResult {
  const intents = intentsFromFile(state.intents);
  const byId = new Map(intents.map((i) => [i.id, i]));
  const err = (error: string): IntentCommandResult => ({ ok: false, error });
  const done = (intentOps: LwwOp[], assignOps: LwwOp[] = []): IntentCommandResult =>
    ({ ok: true, intentOps, assignOps });
  switch (cmd.type) {
    case 'create': {
      const name = cleanName(cmd.name);
      if (!cmd.id || !/^[A-Za-z0-9_-]{1,64}$/.test(cmd.id)) return err('invalid id');
      if (byId.has(cmd.id)) return err('an intent with this id already exists');
      if (!name) return err('name is required');
      if (name.length > MAX_NAME) return err(`name is longer than ${MAX_NAME} characters`);
      if (PLACEHOLDER_RE.test(name)) return err('name cannot contain a __PLACEHOLDER__');
      if (cmd.parent) {
        if (!byId.has(cmd.parent)) return err('parent not found');
        if (isIntentArchived(intents, cmd.parent)) return err('parent is archived');
      }
      const color = isColor(cmd.color)
        ? cmd.color
        : (cmd.parent ? byId.get(cmd.parent)!.color : INTENT_COLORS[intents.filter((i) => !i.parent).length % INTENT_COLORS.length]);
      return done([
        { key: ikey(cmd.id, 'name'), value: name },
        { key: ikey(cmd.id, 'parent'), value: cmd.parent ?? null },
        { key: ikey(cmd.id, 'color'), value: color },
        { key: ikey(cmd.id, 'archived'), value: false },
        { key: ikey(cmd.id, 'order'), value: now },
        { key: ikey(cmd.id, 'createdAt'), value: now },
      ]);
    }
    case 'rename': {
      const name = cleanName(cmd.name);
      if (!byId.has(cmd.id)) return err('intent not found');
      if (!name) return err('name is required');
      if (name.length > MAX_NAME) return err(`name is longer than ${MAX_NAME} characters`);
      if (PLACEHOLDER_RE.test(name)) return err('name cannot contain a __PLACEHOLDER__');
      return done([{ key: ikey(cmd.id, 'name'), value: name }]);
    }
    case 'move': {
      if (!byId.has(cmd.id)) return err('intent not found');
      const parent = cmd.parent ?? null;
      if (parent) {
        if (!byId.has(parent)) return err('parent not found');
        if (parent === cmd.id || descendantIds(intents, cmd.id).includes(parent)) return err('cannot move an intent under itself');
      }
      return done([
        { key: ikey(cmd.id, 'parent'), value: parent },
        { key: ikey(cmd.id, 'order'), value: now },
      ]);
    }
    case 'color': {
      if (!byId.has(cmd.id)) return err('intent not found');
      if (!isColor(cmd.color)) return err('color must be #RRGGBB');
      return done([{ key: ikey(cmd.id, 'color'), value: cmd.color }]);
    }
    case 'archive': {
      if (!byId.has(cmd.id)) return err('intent not found');
      // Unarchive = unmerge too: a merged intent made visible again must
      // count its own meetings, so its mergedInto key is cleared (LWW remove).
      const ops: LwwOp[] = [{ key: ikey(cmd.id, 'archived'), value: !!cmd.archived }];
      const mk = `i|${cmd.id}|mergedInto`;
      if (!cmd.archived && typeof asLww(state.intents).entries[mk]?.v === 'string') ops.push({ key: mk, remove: true });
      return done(ops);
    }
    case 'reorder': {
      if (!byId.has(cmd.id)) return err('intent not found');
      if (!Number.isFinite(cmd.order)) return err('order must be a number');
      return done([{ key: ikey(cmd.id, 'order'), value: cmd.order }]);
    }
    case 'goal':
    case 'description':
    case 'splitHint': {
      if (!byId.has(cmd.id)) return err('intent not found');
      const text = cmd.type === 'goal' ? cleanName(cmd.goal) : cleanText(cmd.type === 'description' ? cmd.description : cmd.splitHint);
      const max = TEXT_MAX[cmd.type];
      if (text.length > max) return err(`${cmd.type} is longer than ${max} characters`);
      if (PLACEHOLDER_RE.test(text)) return err(`${cmd.type} cannot contain a __PLACEHOLDER__`);
      const key = tkey(cmd.id, cmd.type);
      const cur = asLww(state.intents).entries[key]?.v;
      // Clearing removes the key (LWW remove), so an empty field leaves no value behind.
      if (!text) return done(typeof cur === 'string' ? [{ key, remove: true }] : []);
      if (cur === text) return done([]);
      return done([{ key, value: text }]);
    }
    case 'format': {
      if (!byId.has(cmd.id)) return err('intent not found');
      const on = asLww(state.intents).entries[fkey(cmd.id)]?.v === true;
      if (on === (cmd.format === true)) return done([]);
      return done([cmd.format === true ? { key: fkey(cmd.id), value: true } : { key: fkey(cmd.id), remove: true }]);
    }
    case 'assign': {
      if (!cmd.eventId) return err('eventId is required');
      const ids = [...new Set((cmd.ids ?? []).filter((x) => typeof x === 'string'))];
      const unknown = ids.filter((x) => !byId.has(x));
      if (unknown.length) return err(`unknown intent: ${unknown.join(', ')}`);
      const ops: LwwOp[] = [{ key: ekey(cmd.eventId), value: { ids } }];
      // Series rule: the FIRST confirmation of a series files the other
      // instances (solid). Once the series has a rule, editing one instance
      // writes only that instance — it must never re-file the whole series.
      if (cmd.seriesId && ids.length && seriesRule(state.assign, cmd.seriesId) === null) {
        ops.push({ key: skey(cmd.seriesId), value: { ids } });
      }
      return done([], ops);
    }
    case 'none':
      if (!cmd.eventId) return err('eventId is required');
      return done([], [{ key: ekey(cmd.eventId), value: { none: true } }]);
    case 'clear':
      if (!cmd.eventId) return err('eventId is required');
      return done([], [{ key: ekey(cmd.eventId), remove: true }]);
    case 'backfill': {
      if (!Number.isFinite(cmd.from)) return err('from must be a time');
      const cur = inboxFromMarker(state.assign);
      if (cur !== null && cur <= cmd.from) return done([], []);
      return done([], [{ key: INBOX_FROM_KEY, value: cmd.from }]);
    }
    default:
      return err('unknown command');
  }
}

/** Validate + stamp in one go (main's path, and the harness's). */
export function applyIntentCommand(
  state: IntentState, cmd: IntentCommand, now: number,
): { ok: true; state: IntentState } | { ok: false; error: string } {
  const r = intentCommandOps(state, cmd, now);
  if (!r.ok) return r;
  return {
    ok: true,
    state: {
      intents: applyLwwOps(state.intents, r.intentOps, now),
      assign: applyLwwOps(state.assign, r.assignOps, now),
    },
  };
}

export function newIntentId(rand: () => number = Math.random): string {
  let s = '';
  for (let i = 0; i < 10; i++) s += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(rand() * 36)];
  return `int_${s}`;
}

// ── inbox ──────────────────────────────────────────────────────────────────

/** The fields of a CalendarEvent the inbox reads. */
export interface InboxEvent {
  id: string;
  recurringEventId?: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  eventType?: string | null;
  rsvp?: string | null;
  attendees?: Array<{ email?: string | null }>;
}

const NON_MEETING_TYPES = new Set(['workingLocation', 'outOfOffice', 'focusTime', 'birthday']);

/**
 * Could this event ever be an inbox row? Ended, timed, not declined, not a
 * working-location / OOO / focus-time / birthday item. (Cancelled events
 * never reach here: the calendar fetch drops them.) (Holiday and
 * hidden calendars are filtered by the caller, which knows the roles.)
 *
 * A declined meeting that has a note anyway (recorded after all, or made
 * from its Meet recording while the user was away) is a meeting the user
 * has minutes for: it files like any other. `hasNote` says so.
 */
export function isInboxCandidate(e: InboxEvent, now: number, hasNote = false): boolean {
  if (e.allDay) return false;
  if (e.rsvp === 'declined' && !hasNote) return false;
  if (e.eventType && NON_MEETING_TYPES.has(e.eventType)) return false;
  const end = Date.parse(e.end);
  return Number.isFinite(end) && end <= now;
}

export interface InboxRow<E extends InboxEvent = InboxEvent> {
  event: E;
  assignment: ResolvedAssignment;
  endMs: number;
  startMs: number;
}

/** Unfiled on top (newest end first); filed / none below (newest start first). */
export function buildInbox<E extends InboxEvent>(
  events: readonly E[], assignRaw: unknown, since: number | null, now: number, alias?: IntentAlias | null,
  hasNote: (eventId: string) => boolean = () => false,
): { unfiled: InboxRow<E>[]; filed: InboxRow<E>[] } {
  if (since === null) return { unfiled: [], filed: [] };
  const seen = new Set<string>();
  const unfiled: InboxRow<E>[] = [];
  const filed: InboxRow<E>[] = [];
  for (const e of events) {
    if (seen.has(e.id) || !isInboxCandidate(e, now, hasNote(e.id))) continue;
    const endMs = Date.parse(e.end);
    if (endMs <= since) continue;
    seen.add(e.id);
    const assignment = resolveAssignment(assignRaw, e.id, e.recurringEventId, alias);
    const row = { event: e, assignment, endMs, startMs: Date.parse(e.start) };
    (assignment.state === 'unfiled' ? unfiled : filed).push(row);
  }
  unfiled.sort((a, b) => b.endMs - a.endMs);
  filed.sort((a, b) => b.startMs - a.startMs);
  return { unfiled, filed };
}

/**
 * Item 7: unfiled instances of a recurring series that has no rule yet are
 * shown as ONE row — the most recent instance, with `count` instances in
 * all. Confirming it writes the series rule (first confirmation), which
 * files the others. Rows keep their order (newest end first).
 */
export function groupUnfiledSeries<R extends { event: InboxEvent }>(
  rows: readonly R[], assignRaw: unknown,
): Array<R & { count: number }> {
  const out: Array<R & { count: number }> = [];
  const bySeries = new Map<string, R & { count: number }>();
  for (const r of rows) {
    const sid = r.event.recurringEventId;
    if (sid && seriesRule(assignRaw, sid) === null) {
      const g = bySeries.get(sid);
      if (g) { g.count++; continue; }
      const row = { ...r, count: 1 };
      bySeries.set(sid, row);
      out.push(row);
    } else {
      out.push({ ...r, count: 1 });
    }
  }
  return out;
}

/** Red dot: ended within INTENT_FRESH_MS and still unfiled. */
export function isFreshUnfiled(endMs: number, assignment: ResolvedAssignment, now: number): boolean {
  return assignment.state === 'unfiled' && endMs <= now && now - endMs < INTENT_FRESH_MS;
}

// ── guesses ────────────────────────────────────────────────────────────────

/**
 * The `intents` field of the summary's note.json, tolerantly: an array of
 * `{ id }` (or bare id strings), order kept, duplicates and garbage dropped,
 * ids not in `known` dropped (when given), at most INTENT_MAX_GUESSES.
 */
export function parseIntentGuesses(raw: unknown, known?: ReadonlySet<string> | null): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item
      : (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string')
        ? (item as { id: string }).id : null;
    const t = id?.trim();
    if (!t || out.includes(t)) continue;
    if (known && !known.has(t)) continue;
    out.push(t);
    if (out.length >= INTENT_MAX_GUESSES) break;
  }
  return out;
}

/** The same, from a whole note.json body (string). Never throws. */
export function parseNoteJsonIntents(body: string | null | undefined, known?: ReadonlySet<string> | null): string[] {
  if (!body) return [];
  try {
    const j = JSON.parse(body) as unknown;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return [];
    return parseIntentGuesses((j as { intents?: unknown }).intents, known);
  } catch {
    return [];
  }
}

const normTitle = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

function nameWords(name: string): string[] {
  return name.toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 || /[\u3400-\u9fff]/.test(w));
}

export interface GuessHistoryItem {
  title: string;
  recurringEventId?: string;
  attendees?: string[];
  ids: string[];
}

/**
 * Local guesses for an event with no recording (no claude call):
 *   1. a past confirmed instance of the same series → its intents;
 *   2. past confirmed events with the same title;
 *   3. past confirmed events sharing attendees (Jaccard ≥ 0.5);
 *   4. intents whose name words appear in the title.
 * Only active intents, unique, at most INTENT_MAX_GUESSES, best first.
 */
export function heuristicGuesses(
  target: { title: string; recurringEventId?: string; attendees?: string[] },
  history: readonly GuessHistoryItem[],
  intents: readonly Intent[],
): string[] {
  return guessFromIndex(buildGuessIndex(history, intents), target);
}

/**
 * The history pre-indexed (review item 5): series / title / attendee maps
 * and the live intents' name words, built once per history change, so a
 * guess costs O(the target's attendees' history), not O(all history).
 */
export interface GuessIndex {
  live: Set<string>;
  bySeries: Map<string, string[][]>;
  byTitle: Map<string, string[][]>;
  byAttendee: Map<string, number[]>;
  attendeeSets: Array<{ size: number; ids: string[] }>;
  nameWords: Array<{ id: string; words: string[] }>;
}

export function buildGuessIndex(history: readonly GuessHistoryItem[], intents: readonly Intent[]): GuessIndex {
  const act = activeIntents(intents);
  const idx: GuessIndex = {
    live: new Set(act.map((i) => i.id)),
    bySeries: new Map(), byTitle: new Map(), byAttendee: new Map(), attendeeSets: [],
    nameWords: act.map((i) => ({ id: i.id, words: nameWords(i.name) })).filter((x) => x.words.length),
  };
  const push = <K>(m: Map<K, string[][]>, k: K, ids: string[]): void => {
    const l = m.get(k); if (l) l.push(ids); else m.set(k, [ids]);
  };
  for (const h of history) {
    if (h.recurringEventId) push(idx.bySeries, h.recurringEventId, h.ids);
    const t = normTitle(h.title);
    if (t) push(idx.byTitle, t, h.ids);
    const theirs = new Set((h.attendees ?? []).map((a) => a.toLowerCase()));
    if (theirs.size) {
      const n = idx.attendeeSets.push({ size: theirs.size, ids: h.ids }) - 1;
      for (const a of theirs) { const l = idx.byAttendee.get(a); if (l) l.push(n); else idx.byAttendee.set(a, [n]); }
    }
  }
  return idx;
}

export function guessFromIndex(
  idx: GuessIndex, target: { title: string; recurringEventId?: string; attendees?: string[] },
): string[] {
  const out: string[] = [];
  const add = (ids: readonly string[]): void => {
    for (const id of ids) {
      if (out.length >= INTENT_MAX_GUESSES) return;
      if (idx.live.has(id) && !out.includes(id)) out.push(id);
    }
  };
  if (target.recurringEventId) for (const ids of idx.bySeries.get(target.recurringEventId) ?? []) add(ids);
  const t = normTitle(target.title);
  if (t) for (const ids of idx.byTitle.get(t) ?? []) add(ids);
  const mine = new Set((target.attendees ?? []).map((a) => a.toLowerCase()));
  if (mine.size) {
    const inter = new Map<number, number>();
    for (const a of mine) for (const n of idx.byAttendee.get(a) ?? []) inter.set(n, (inter.get(n) ?? 0) + 1);
    const scored: Array<{ s: number; n: number }> = [];
    for (const [n, k] of inter) {
      const s = k / (mine.size + idx.attendeeSets[n].size - k);
      if (s >= 0.5) scored.push({ s, n });
    }
    scored.sort((a, b) => b.s - a.s || a.n - b.n);
    for (const x of scored) add(idx.attendeeSets[x.n].ids);
  }
  const tl = target.title.toLowerCase();
  const tokens = new Set(nameWords(target.title));
  for (const { id, words } of idx.nameWords) {
    if (words.some((w) => tokens.has(w) || (/[\u3400-\u9fff]/.test(w) && tl.includes(w)))) add([id]);
  }
  return out;
}

/**
 * The 1 / 2 / 3 options of an inbox row: confirmed first, then guesses,
 * live only, at most 3. NOT stable across a pick (a picked guess becomes
 * confirmed and moves up) — the inbox freezes this list while a row is
 * expanded (review: numbering must not jump).
 */
export function rowOptions(confirmed: readonly string[], guesses: readonly string[], isLive: (id: string) => boolean): string[] {
  const out: string[] = [];
  for (const id of [...confirmed, ...guesses]) {
    if (!out.includes(id) && isLive(id)) out.push(id);
    if (out.length >= INTENT_MAX_GUESSES) break;
  }
  return out;
}

/** Note guesses first (claude's order), then local ones; max 3, live only. */
export function combineGuesses(fromNote: readonly string[], local: readonly string[], intents: readonly Intent[]): string[] {
  const live = new Set(activeIntents(intents).map((i) => i.id));
  const out: string[] = [];
  for (const id of [...fromNote, ...local]) {
    if (out.length >= INTENT_MAX_GUESSES) break;
    if (live.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

// ── summary prompt block ───────────────────────────────────────────────────

/**
 * The calendar series of a Google event instance id (`<series>_<YYYYMMDD>`
 * or `<series>_<YYYYMMDDTHHMMSSZ>`), or null. Main has no calendar copy, so
 * this is how post-processing finds a series rule for a recorded instance.
 */
export function seriesIdFromEventId(eventId: string): string | null {
  const m = /^(.+)_\d{8}(?:T\d{6}Z?)?$/.exec(eventId);
  return m ? m[1] : null;
}

/** Does any intent carry a goal or description? (false → the prompt block is the pre-0.8.61 one.) */
export function hasIntentContext(intents: readonly Intent[]): boolean {
  return activeIntents(intents).some((i) => !!(i.goal || i.description));
}

export interface IntentPromptOptions {
  /**
   * Intent ids this meeting was already filed under before summarizing
   * (resolveAssignment 'filed'). Only used when some intent has context.
   */
  filedIds?: readonly string[] | null;
}

/** Goal / description lines for one intent, its ancestors' first (root → leaf). */
function contextLines(intents: readonly Intent[], id: string): string[] {
  const byId = new Map(intents.map((i) => [i.id, i]));
  const out: string[] = [];
  for (const x of [...ancestorIds(intents, id), id]) {
    const i = byId.get(x);
    if (!i || !(i.goal || i.description)) continue;
    const who = x === id ? '' : ` (from ${i.name})`;
    if (i.goal) out.push(`  Goal${who}: ${i.goal}`);
    if (i.description) {
      out.push(`  Description${who}:`);
      for (const l of i.description.split('\n')) out.push(l ? `    ${l}` : '');
    }
  }
  return out;
}

/**
 * The block for one recording's summary (main's post-processing): the
 * event's assignment — its own entry, else its series rule found through the
 * Google instance id — decides "already filed". Tested by prompt-context.mjs.
 */
export function intentPromptBlockForEvent(state: IntentState, eventId: string): string {
  const filed = resolveAssignment(state.assign, eventId, seriesIdFromEventId(eventId), state.alias);
  return buildIntentPromptBlock(intentsFromFile(state.intents), {
    filedIds: filed.state === 'filed' ? filed.ids : null,
  });
}

/**
 * Substituted at the `__INTENTS__` line of the summary prompt (post-meet.sh
 * heredoc + recorderPrompt.ts). Empty when there are no active intents —
 * the line is then removed and the prompt is byte-identical to before.
 * When no intent has a goal or description, the block is exactly the
 * 0.8.58–0.8.60 one (tests/intents/prompt-context.mjs pins that).
 */
export function buildIntentPromptBlock(intents: readonly Intent[], opts: IntentPromptOptions = {}): string {
  const live = flattenIntentTree(activeIntents(intents));
  if (!live.length) return '';
  const lines = [
    '',
    "The user's intents (what their meetings are for), as id — path:",
    ...live.map((i) => `- ${i.id} — ${intentPath(intents, i.id)}`),
    '',
  ];
  const guessAsk = 'In the JSON object, also include "intents": [{"id": "…"}] — the intents above this meeting belongs to, at most 3, most likely first. Use only ids from this list; use [] when none fits. Do not mention intents in the markdown note.';
  if (!hasIntentContext(intents)) {
    lines.push(guessAsk);
    return lines.join('\n') + '\n';
  }
  const liveIds = new Set(live.map((i) => i.id));
  const filed = [...new Set(opts.filedIds ?? [])].filter((id) => liveIds.has(id));
  lines.push(
    "What the user wrote about some of these intents (a child intent's goal includes its parents'):",
  );
  for (const i of live) {
    const ctx = contextLines(intents, i.id);
    if (ctx.length) lines.push(`- ${i.id} — ${intentPath(intents, i.id)}`, ...ctx);
  }
  lines.push('');
  if (filed.length) {
    lines.push(
      `This meeting is already filed under: ${filed.map((id) => `${id} — ${intentPath(intents, id)}`).join('; ')}. Treat that as its intent; do not guess another.`,
      '',
      `In the JSON object, also include "intents": [${filed.map((id) => `{"id": "${id}"}`).join(', ')}]. Do not mention intents in the markdown note.`,
    );
  } else {
    lines.push(guessAsk);
  }
  lines.push(
    '',
    filed.length
      ? "Decisions, action items, open questions and follow-ups (the \"## Decisions\", \"## Action items\", \"## Open questions\" and \"## Follow-ups for me\" sections and the \"decisions\", \"actions\", \"openQuestions\" and \"followups\" arrays): when that intent, or one of its parents, has a goal above, keep only items relevant to that goal and worth following up; omit the rest — do not move an omitted item into another section. Omit only items clearly unrelated to the goal; when unsure, or when someone was named to do it, keep the item. Never fabricate or reword an item to make it fit a goal — when nothing qualifies, leave the section out and the array empty. The TL;DR and every other section are unchanged."
      : "Decisions, action items, open questions and follow-ups (the \"## Decisions\", \"## Action items\", \"## Open questions\" and \"## Follow-ups for me\" sections and the \"decisions\", \"actions\", \"openQuestions\" and \"followups\" arrays): when the intent you pick, or one of its parents, has a goal above, keep only items relevant to that goal and worth following up; omit the rest — do not move an omitted item into another section. Omit only items clearly unrelated to the goal; when unsure, or when someone was named to do it, keep the item. When no intent with a goal fits, keep the usual rules. Never fabricate or reword an item to make it fit a goal — when nothing qualifies, leave the section out and the array empty. The TL;DR and every other section are unchanged.",
  );
  return lines.join('\n') + '\n';
}
