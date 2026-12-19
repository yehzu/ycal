// intentsStore — the intent TREE lives in an op log (`intent-ops/<deviceId>.json`,
// one append-only file per device, pure model in @shared/intentOps); the
// assignments live in event-intents.json as before. intents.json is kept as
// a MATERIALIZED snapshot of the replay in the 0.8.58 format so older peers
// keep working, and edits those peers make to it come back in as `import`
// ops (only when the value differs from the replay and is not another new
// device's marked write-back).
//
// Both LWW files keep CLAUDE.md invariant #11's three parts (per-entry
// clocks, main is the only stamper, an in-memory authoritative copy whose
// union is written back), plus:
//   - an unreadable file at cold start (no in-memory copy yet) — or an
//     unreadable OWN op file — BLOCKS writes instead of overwriting it;
//   - `peekIntentState` never writes (the CLI uses it): the first-upgrade
//     snapshot and any imports are replayed virtually there;
//   - first upgrade: intents.json / event-intents.json are copied ONCE to
//     userData (never synced) as `<name>.backup-<version>.json` before the
//     op log writes anything;
//   - no file is ever created for a user with zero intents.
// Nothing here talks to Google.

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EVENT_INTENTS_FILE, INTENTS_FILE, applyIntentCommand, applyLwwOps, emptyLww, intentCommandOps, lwwSignature, mergeLww,
  newIntentId, normalizeLww, type IntentCommand, type IntentState, type LwwFile, type LwwOp,
} from '@shared/intents';
import {
  INTENT_OPS_DIR, bodySkips, carryItems, carryRestore, undoBase, importOpsFromLww, isIntentOpBody, lwwMaxClock, nextHlc, nextSeq, opsMaxT,
  parseOpFile, parseOpId, redoTarget, replayIntents, replayOps, serializeOpFile, snapshotOpFromLww,
  undoTarget, unionOps, writeBackLww, type CarryItem, type CarryRequest, type IntentHistory, type IntentOp, type IntentOpBody, type ReplayState,
} from '@shared/intentOps';
import {
  listDirFiles, ownDirFileName, peekOwnDirFileName, readJsonStrict, readOwnDirFile, writeJson, writeOwnDirFile,
} from './cloudStore';

const CORRUPT_ERROR = 'intents are still syncing (the file on disk is unreadable right now) — try again in a moment';

class LwwStore {
  private authoritative: LwwFile | null = null;
  constructor(readonly filename: string) {}

  /** Disk ∪ memory, without writing. `blocked`: unreadable disk, nothing in memory. */
  peek(): { file: LwwFile; blocked: boolean; diskBehind: boolean; diskExists: boolean } {
    const res = readJsonStrict<LwwFile>(this.filename);
    if (res.status === 'corrupt') {
      return { file: this.authoritative ?? emptyLww(), blocked: !this.authoritative, diskBehind: false, diskExists: true };
    }
    const disk = res.data ? normalizeLww(res.data) : emptyLww();
    const merged = mergeLww(this.authoritative ?? disk, disk);
    return {
      file: merged,
      blocked: false,
      diskBehind: !!res.data && lwwSignature(merged) !== lwwSignature(disk),
      diskExists: res.status === 'ok',
    };
  }

  private reconcileDisk(): { file: LwwFile; blocked: boolean } {
    const p = this.peek();
    if (p.blocked) return p;
    this.authoritative = p.file;
    if (p.diskBehind) writeJson(this.filename, p.file);
    return p;
  }

  get(): LwwFile { return this.reconcileDisk().file; }
  isBlocked(): boolean { return this.reconcileDisk().blocked; }

  commit(next: LwwFile): void {
    this.authoritative = next;
    // Never create the file for nothing (a zero-intent Mac stays clean);
    // writeJson itself skips a body equal to what is on disk.
    if (Object.keys(next.entries).length === 0 && readJsonStrict(this.filename).status === 'missing') return;
    writeJson(this.filename, next);
  }

  ingestRemote(body: string): { file: LwwFile; changed: boolean; movedLocal: boolean } {
    // What this process showed before the remote arrived. The iCloud
    // watcher calls in AFTER the new body is already on disk, so comparing
    // against a fresh reconcile would always say "nothing moved".
    const before = this.authoritative;
    let remote: LwwFile;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        return { file: this.authoritative ?? emptyLww(), changed: false, movedLocal: false };
      }
      remote = normalizeLww(parsed);
    } catch {
      return { file: this.authoritative ?? emptyLww(), changed: false, movedLocal: false };
    }
    const p = this.peek();
    const base = p.blocked ? (before ?? emptyLww()) : p.file;
    const merged = mergeLww(base, remote);
    this.authoritative = merged;
    const diskSig = p.blocked ? null : lwwSignature(p.file);
    if (p.blocked || diskSig !== lwwSignature(merged) || p.diskBehind) writeJson(this.filename, merged);
    const movedLocal = lwwSignature(merged) !== lwwSignature(before ?? emptyLww());
    return { file: merged, changed: movedLocal || lwwSignature(merged) !== lwwSignature(remote), movedLocal };
  }

  /** Tests: forget the in-memory copy (a cold start). */
  reset(): void { this.authoritative = null; }
}

const intentsFile = new LwwStore(INTENTS_FILE);
const assignFile = new LwwStore(EVENT_INTENTS_FILE);
const listeners = new Set<(s: IntentState) => void>();

export { INTENTS_FILE, EVENT_INTENTS_FILE };

// ── configuration (index.ts; tests) ───────────────────────────────────────

let backupDir: string | null = null;
let appVersion = '0';

/** Where the one-time upgrade backup goes (userData — never synced) and under which version. */
export function configureIntentsStore(opts: { backupDir: string; appVersion: string }): void {
  backupDir = opts.backupDir;
  appVersion = opts.appVersion.replace(/[^0-9A-Za-z.-]/g, '');
}

const backupName = (file: string): string => file.replace(/\.json$/, `.backup-${appVersion}.json`);

/**
 * First upgrade: copy both LWW files into userData BEFORE the op log writes
 * anything. Once ever (any `intents.backup-*.json` present = done). Returns
 * false when a file is unreadable right now (try again; don't write yet).
 */
function ensureUpgradeBackup(): boolean {
  if (!backupDir) return true;
  let names: string[] = [];
  try { names = fs.readdirSync(backupDir); } catch { /* missing dir → create below */ }
  if (names.some((n) => /^intents\.backup-.+\.json$/.test(n))) return true;
  const reads = [EVENT_INTENTS_FILE, INTENTS_FILE].map((f) => ({ f, r: readJsonStrict<unknown>(f) }));
  if (reads.every((x) => x.r.status === 'missing')) return true; // zero-intent user: nothing to keep
  if (reads.some((x) => x.r.status === 'corrupt')) return false;
  fs.mkdirSync(backupDir, { recursive: true });
  // intents.json's backup last: its presence is the "done" marker.
  for (const { f, r } of reads) {
    fs.writeFileSync(path.join(backupDir, backupName(f)), JSON.stringify(r.data ?? null, null, 2));
  }
  return true;
}

// ── the op log ────────────────────────────────────────────────────────────

interface Computed {
  sorted: IntentOp[];
  st: ReplayState;
  /** Derived ops not yet in any file (first-upgrade snapshot, imports). */
  derived: IntentOp[];
  /** intents.json as the replay says it should be. */
  materialized: LwwFile;
  writeBack: LwwFile | null;
  seenT: number;
}

function readAllOps(): IntentOp[][] {
  return listDirFiles(INTENT_OPS_DIR).map((f) => parseOpFile(f.body)?.ops ?? []);
}

/** Pure-ish: replay files + derived ops over an LWW file. No writes. */
function compute(lww: LwwFile, lists: IntentOp[][], now: number): Computed {
  let sorted = unionOps(lists);
  const derived: IntentOp[] = [];
  // First upgrade — only when no device has an op log yet. A Mac upgrading
  // after another one already has (synced) ops; its LWW diffs, if any,
  // become imports below.
  if (sorted.length === 0) {
    const snap = snapshotOpFromLww(lww);
    if (snap) { derived.push(snap); sorted = unionOps([[snap]]); }
  }
  let st = replayOps(sorted);
  const known = new Set(sorted.map((o) => o.id));
  const imports = importOpsFromLww(lww, st).filter((o) => !known.has(o.id));
  if (imports.length) {
    derived.push(...imports);
    sorted = unionOps([sorted, imports]);
    st = replayOps(sorted);
  }
  const seenT = opsMaxT(sorted);
  const writeBack = writeBackLww(lww, st, now, seenT);
  return { sorted, st, derived, materialized: writeBack ?? lww, writeBack, seenT };
}

/** Own op file: null = none yet; 'blocked' = on disk but unreadable (never overwrite it). */
function readOwnOps(): IntentOp[] | null | 'blocked' {
  const body = readOwnDirFile(INTENT_OPS_DIR);
  if (body === null) return null;
  const f = parseOpFile(body);
  return f ? f.ops : 'blocked';
}

function appendOwnOps(ops: readonly IntentOp[]): void {
  if (!ops.length) return;
  const own = readOwnOps();
  if (own === 'blocked') throw new Error(CORRUPT_ERROR);
  const device = ownDirFileName().replace(/\.json$/, '');
  const have = new Set((own ?? []).map((o) => o.id));
  const next = [...(own ?? []), ...ops.filter((o) => !have.has(o.id))];
  writeOwnDirFile(INTENT_OPS_DIR, serializeOpFile({ version: 1, device, ops: next }));
}

function currentDevice(): string {
  return ownDirFileName().replace(/\.json$/, '');
}

function isBlocked(): boolean {
  if (intentsFile.isBlocked() || assignFile.isBlocked()) return true;
  if (peekOwnDirFileName() && readOwnOps() === 'blocked') return true;
  return false;
}

let lastAlias: Record<string, string> = {};

/**
 * GUI path: back up (once), replay, persist derived ops to this device's
 * file and the materialized snapshot to intents.json. Refuses to write
 * anything while a file is unreadable.
 */
function sync(): { state: IntentState; c: Computed } {
  // The backup comes first: even reconciling the LWW copy can write.
  const backedUp = ensureUpgradeBackup();
  const lww = intentsFile.get();
  const c = compute(lww, readAllOps(), Date.now());
  lastAlias = c.st.alias;
  const canWrite = backedUp && !isBlocked();
  if (canWrite) {
    if (c.derived.length) appendOwnOps(c.derived);
    if (c.writeBack) intentsFile.commit(c.writeBack);
  }
  return { state: { intents: c.materialized, assign: assignFile.get(), alias: c.st.alias }, c };
}

export function getIntentState(): IntentState {
  return sync().state;
}

/** Read without ever writing to disk (the CLI's path). */
export function peekIntentState(): IntentState {
  const c = compute(intentsFile.peek().file, readAllOps(), Date.now());
  return { intents: c.materialized, assign: assignFile.peek().file, alias: c.st.alias };
}

function announce(s: IntentState): void {
  for (const fn of listeners) {
    try { fn(s); } catch (e) { console.error('[yCal intents] listener failed', e); }
  }
}

type Result = { ok: true; state: IntentState; id?: string; notice?: string } | { ok: false; error: string };

/** Append authored op bodies as ops (HLC-stamped), then replay + write back. */
function appendAuthored(bodies: IntentOpBody[], c: Computed): IntentState {
  const device = currentDevice();
  const own = readOwnOps();
  if (own === 'blocked') throw new Error(CORRUPT_ERROR);
  let seq = nextSeq([...c.sorted, ...(own ?? [])], device);
  let t = nextHlc(Math.max(c.seenT, lwwMaxClock(c.materialized)), Date.now());
  const ops: IntentOp[] = bodies.map((b) => ({ ...b, id: `${device}:${seq++}`, t: t++ } as IntentOp));
  appendOwnOps([...c.derived, ...ops]);
  return sync().state;
}

const fieldOf = (ops: LwwOp[], f: string): unknown => ops.find((o) => o.key.endsWith(`|${f}`))?.value;

/** The op one Settings-style tree command becomes (validated already). */
function commandBody(cmd: IntentCommand, ops: LwwOp[]): IntentOpBody | null {
  switch (cmd.type) {
    case 'create':
      return {
        kind: 'create', node: cmd.id, name: String(fieldOf(ops, 'name')), parent: (fieldOf(ops, 'parent') as string | null) ?? null,
        color: String(fieldOf(ops, 'color')), order: Number(fieldOf(ops, 'order')), createdAt: Number(fieldOf(ops, 'createdAt')),
      };
    case 'rename': return { kind: 'rename', node: cmd.id, name: String(fieldOf(ops, 'name')) };
    case 'move': return { kind: 'move', node: cmd.id, parent: (fieldOf(ops, 'parent') as string | null) ?? null, order: Number(fieldOf(ops, 'order')) };
    case 'color': return { kind: 'color', node: cmd.id, color: cmd.color };
    case 'archive': return { kind: cmd.archived ? 'archive' : 'unarchive', node: cmd.id };
    case 'reorder': return { kind: 'reorder', node: cmd.id, order: cmd.order };
    default: return null;
  }
}

/**
 * One IntentCommand (renderer Settings UI, inbox, CLI). Tree commands become
 * ONE op each, applied immediately; assignment commands stay per-entry LWW
 * writes to event-intents.json exactly as before. `create` gets its id here
 * when absent.
 */
export function runIntentCommand(cmd: IntentCommand): Result {
  if (isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  const { state: base, c } = sync();
  const cc: IntentCommand = cmd.type === 'create' && !cmd.id ? { ...cmd, id: newIntentId() } : cmd;
  const now = Date.now();
  if (cc.type === 'assign' || cc.type === 'none' || cc.type === 'clear' || cc.type === 'backfill') {
    const r = applyIntentCommand(base, cc, now);
    if (!r.ok) return r;
    assignFile.commit(r.state.assign);
    return { ok: true, state: { ...base, assign: r.state.assign } };
  }
  const v = intentCommandOps(base, cc, now);
  if (!v.ok) return v;
  const body = commandBody(cc, v.intentOps);
  if (!body) return { ok: false, error: 'unknown command' };
  const state = appendAuthored([body], c);
  return { ok: true, state, ...(cc.type === 'create' ? { id: cc.id } : {}) };
}

const GROUPABLE = new Set(['create', 'fork', 'rename', 'move', 'merge', 'archive', 'unarchive', 'color', 'reorder']);

/**
 * A batch (the mind map's Apply) as ONE `group` op — refused whole if any
 * part would be skipped. `carry` (fork "bring meetings"): each request must
 * move a meeting from a fork's parent to that fork; the previous / written
 * values are recorded IN the group op (`carry`), then written to
 * event-intents.json once, here (replay on any device never writes them).
 */
export function applyIntentGroup(bodies: unknown, carry?: unknown): Result {
  if (!Array.isArray(bodies) || bodies.length === 0) return { ok: false, error: 'nothing to apply' };
  if (!bodies.every((b) => isIntentOpBody(b) && GROUPABLE.has((b as IntentOpBody).kind))) return { ok: false, error: 'invalid op in batch' };
  if (carry !== undefined && carry !== null && !Array.isArray(carry)) return { ok: false, error: 'invalid meetings to bring' };
  if (isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  const { c } = sync();
  const reqs = (carry ?? []) as CarryRequest[];
  const forks = new Map<string, string | null>();
  for (const b of bodies as IntentOpBody[]) if (b.kind === 'fork') forks.set(b.node, b.parent);
  for (const r of reqs) {
    if (!r || typeof r !== 'object' || !forks.has(r.to) || forks.get(r.to) !== r.from) return { ok: false, error: 'meetings can only be brought from a fork’s parent' };
  }
  let items: CarryItem[] = [];
  if (reqs.length) {
    const ci = carryItems(assignFile.get(), reqs, c.st.alias);
    if (!ci.ok) return ci;
    items = ci.items;
  }
  const group: IntentOpBody = { kind: 'group', ops: bodies as IntentOpBody[], ...(items.length ? { carry: items } : {}) };
  const skips = bodySkips(c.sorted, group, nextHlc(c.seenT, Date.now()));
  if (skips.length) return { ok: false, error: `cannot apply: ${skips.map((s) => `#${(s.sub ?? 0) + 1} ${s.kind} (${s.reason})`).join(', ')}` };
  const state = appendAuthored([group], c);
  if (!items.length) return { ok: true, state };
  const assign = applyLwwOps(assignFile.get(), items.map((i) => ({ key: i.key, value: i.next })), Date.now());
  assignFile.commit(assign);
  return { ok: true, state: { ...state, assign } };
}

/**
 * After an undo / redo op `undoId` was appended: if the chain ends at a group
 * with carry, restore its assignments on THIS device — back to prev when the
 * group is now reverted, forward to next when it is effective again — only
 * where the key still holds what the other side wrote.
 */
function settleCarry(state: IntentState, undoId: string): Result {
  const sorted = unionOps(readAllOps());
  const base = undoBase(sorted, undoId);
  if (!base || base.kind !== 'group' || !base.carry?.length) return { ok: true, state };
  const dir = replayOps(sorted).reverted.has(base.id) ? 'undo' : 'redo';
  const r = carryRestore(assignFile.get(), base.carry, dir);
  let assign = state.assign;
  if (r.writes.length) {
    assign = applyLwwOps(assignFile.get(), r.writes, Date.now());
    assignFile.commit(assign);
  }
  const moved = r.writes.length;
  const notice = r.kept.length
    ? `${moved} meeting${moved === 1 ? '' : 's'} restored · ${r.kept.length} kept as you edited ${r.kept.length === 1 ? 'it' : 'them'} later`
    : undefined;
  return { ok: true, state: { ...state, assign }, ...(notice ? { notice } : {}) };
}

function appendUndo(target: string, c: Computed): Result {
  const state = appendAuthored([{ kind: 'undo', target }], c);
  const own = readOwnOps();
  const mine = own && own !== 'blocked' ? own.filter((o) => o.kind === 'undo' && o.target === target) : [];
  const undoId = mine.length ? mine[mine.length - 1].id : null;
  return undoId ? settleCarry(state, undoId) : { ok: true, state };
}

/** ⌘Z: revert the newest effective op (a whole group), or a given op id. */
export function undoIntentOp(target?: string): Result {
  if (isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  const { c } = sync();
  const id = target ?? undoTarget(c.sorted);
  if (!id || !c.sorted.some((o) => o.id === id)) return { ok: false, error: 'nothing to undo' };
  return appendUndo(id, c);
}

/** ⇧⌘Z: cancel the newest undo (when no edit followed it). */
export function redoIntentOp(): Result {
  if (isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  const { c } = sync();
  const id = redoTarget(c.sorted);
  if (!id) return { ok: false, error: 'nothing to redo' };
  return appendUndo(id, c);
}

/** The op list and the replay at an index (default: now). Never writes. */
export function getIntentHistory(index?: number): IntentHistory {
  const c = compute(intentsFile.peek().file, readAllOps(), Date.now());
  const all = replayOps(c.sorted);
  const skipped = new Set(all.skipped.map((s) => s.id));
  const idx = typeof index === 'number' && Number.isFinite(index) ? Math.max(-1, Math.min(c.sorted.length - 1, Math.floor(index))) : c.sorted.length - 1;
  const at = idx === c.sorted.length - 1 ? all : replayOps(c.sorted, idx);
  return {
    ops: c.sorted.map((op) => ({ id: op.id, t: op.t, kind: op.kind, device: parseOpId(op.id).device, reverted: all.reverted.has(op.id), skipped: skipped.has(op.id), op })),
    index: idx,
    intents: replayIntents(at),
    alias: at.alias,
    canUndo: undoTarget(c.sorted) !== null,
    canRedo: redoTarget(c.sorted) !== null,
  };
}

/**
 * Fold a remote LWW body (Drive pull, or the iCloud watcher's re-read) in
 * and write the union back; intents.json then goes through the op-log sync
 * (an older peer's edit → import op). `changed` = push the union back.
 */
export function ingestRemoteIntents(filename: string, body: string): { file: LwwFile; changed: boolean } {
  const store = filename === INTENTS_FILE ? intentsFile : assignFile;
  const r = store.ingestRemote(body);
  if (filename === INTENTS_FILE) {
    const beforeAlias = JSON.stringify(lastAlias);
    const { state, c } = sync();
    const moved = r.movedLocal || c.derived.length > 0 || JSON.stringify(state.alias) !== beforeAlias;
    if (moved) announce(state);
    return { file: state.intents, changed: r.changed || !!c.writeBack };
  }
  if (r.movedLocal) announce(getIntentState());
  return { file: r.file, changed: r.changed };
}

/** A peer's op file changed (iCloud poll or Drive pull): replay and tell the renderer. */
export function ingestRemoteIntentOps(): void {
  announce(getIntentState());
}

/**
 * Dev-only demo mode: write a seed when NEITHER file exists yet (a fresh
 * isolated userData). Never overwrites anything.
 */
export function seedIntentsIfAbsent(seed: IntentState): boolean {
  if (readJsonStrict(INTENTS_FILE).status !== 'missing') return false;
  if (readJsonStrict(EVENT_INTENTS_FILE).status !== 'missing') return false;
  intentsFile.commit(seed.intents);
  assignFile.commit(seed.assign);
  return true;
}

/** Subscribe to changes that arrived from another Mac. */
export function onRemoteIntents(fn: (s: IntentState) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Tests only: simulate a cold start. */
export function __resetIntentsStoreForTests(): void {
  intentsFile.reset();
  assignFile.reset();
  lastAlias = {};
}
