// intentsStore — intents.json (the tree) and event-intents.json (which
// meeting was for what), both cloudStore-routed and Drive-synced, both
// merged PER ENTRY with clocks — the three parts of CLAUDE.md invariant #11,
// with the pure merge in @shared/intents:
//   1. every key carries a clock; an unassign leaves a clock with no value;
//   2. MAIN is the only stamper: the renderer and the CLI send
//      IntentCommands, validated here against the authoritative copy;
//   3. an in-memory authoritative copy per file: every read merges disk
//      against it and writes the recovered union back, so a sync channel
//      replacing the file with a staler blob can't revert anything.
//
// The two LWW files ARE the current state, written exactly as 0.8.58 writes
// them (new keys: `i|<id>|mergedInto`, and `i|<id>|goal` / `description` — plain
// LWW text, never in the history). On top of that:
//   - history: every Apply, Settings tree command, undo and redo appends ONE
//     entry ({key, prev, next} per changed key) to this device's own
//     `intent-ops/<deviceId>.json` (@shared/intentOps). Best effort and
//     never in the way: a missing, evicted, corrupt or wild-clocked history
//     file changes nothing about the state and refuses no write;
//   - first upgrade: intents.json / event-intents.json are copied ONCE to
//     userData (never synced) as `<name>.backup-<version>.json`.
//
// Guards kept from 0.8.58:
//   - a file that is on disk but unreadable (iCloud's 0-byte placeholder,
//     a half-written body) while this process holds no authoritative copy
//     yet BLOCKS writes: a command is refused with an error instead of
//     committing a file that holds only the new entry over the real one;
//   - `peekIntentState` is a read that never writes (the CLI uses it).
//
// Neither file exists until the user creates the first intent; with no
// file, the whole feature is invisible. Nothing here talks to Google.

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EVENT_INTENTS_FILE, INTENTS_FILE, applyIntentCommand, applyLwwOps, emptyLww, lwwSignature, mergeLww,
  newIntentId, normalizeLww, type IntentCommand, type IntentState, type LwwFile,
} from '@shared/intents';
import {
  INTENT_OPS_DIR, aliasFromLww, carryItems, commandBody, diffChanges, hiddenChildrenCount, hiddenChildrenNotice, isIntentOpBody, keptNotice, nextEntrySeq,
  parseEntryId, parseHistoryFile, revertEntry, revertibleChanges, serializeHistoryFile, touchedKeys, translateGroup,
  undoStacks, unionEntries, type CarryRequest, type HistoryChange, type HistoryEntry, type IntentHistory, type IntentOpBody,
} from '@shared/intentOps';
import {
  getOwnDirSeqHigh, isOwnDirName, listDirFiles, ownDirFileName, ownDirSegmentName, peekOwnDirFileName, raiseOwnDirSeqHigh,
  readJsonStrict, readOwnDirFileStrict, writeJson, writeOwnDirFile,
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

// ── upgrade backup ────────────────────────────────────────────────────────

let backupDir: string | null = null;
let appVersion = '0';

/** Where the one-time upgrade backup goes (userData — never synced) and under which version. */
export function configureIntentsStore(opts: { backupDir: string; appVersion: string }): void {
  backupDir = opts.backupDir;
  appVersion = opts.appVersion.replace(/[^0-9A-Za-z.-]/g, '');
}

const backupName = (file: string): string => file.replace(/\.json$/, `.backup-${appVersion}.json`);

/**
 * First run of this version: copy both LWW files into userData before
 * anything writes them. Once ever (any `intents.backup-*.json` = done). A
 * file unreadable right now leaves it NOT done (retried next time); it
 * never blocks a write.
 */
function ensureUpgradeBackup(): void {
  if (!backupDir) return;
  try {
    let names: string[] = [];
    try { names = fs.readdirSync(backupDir); } catch { /* missing dir → create below */ }
    if (names.some((n) => /^intents\.backup-.+\.json$/.test(n))) return;
    const reads = [EVENT_INTENTS_FILE, INTENTS_FILE].map((f) => ({ f, r: readJsonStrict<unknown>(f) }));
    if (reads.every((x) => x.r.status === 'missing')) return; // zero-intent user: nothing to keep
    if (reads.some((x) => x.r.status === 'corrupt')) return;
    fs.mkdirSync(backupDir, { recursive: true });
    // intents.json's backup last: its presence is the "done" marker.
    for (const { f, r } of reads) fs.writeFileSync(path.join(backupDir, backupName(f)), JSON.stringify(r.data ?? null, null, 2));
  } catch (e) {
    console.error('[yCal intents] upgrade backup failed', e);
  }
}

// ── state ─────────────────────────────────────────────────────────────────

const withAlias = (s: { intents: LwwFile; assign: LwwFile }): IntentState => ({ ...s, alias: aliasFromLww(s.intents) });

export function getIntentState(): IntentState {
  ensureUpgradeBackup();
  return withAlias({ intents: intentsFile.get(), assign: assignFile.get() });
}

/** Read without ever writing to disk (the CLI's path). */
export function peekIntentState(): IntentState {
  return withAlias({ intents: intentsFile.peek().file, assign: assignFile.peek().file });
}

function announce(s: IntentState): void {
  for (const fn of listeners) {
    try { fn(s); } catch (e) { console.error('[yCal intents] listener failed', e); }
  }
}

// ── history (best effort) ─────────────────────────────────────────────────

// Own entries this process wrote or read: a file that is evicted or briefly
// replaced by an older copy can't make this device forget its own history.
const ownSeen = new Map<string, HistoryEntry>();
// Own entries not yet on disk (the own file was unreadable when recorded).
let ownPending: HistoryEntry[] = [];

function device(): string | null {
  return peekOwnDirFileName()?.replace(/\.json$/, '') ?? null;
}

function readAllEntries(): HistoryEntry[] {
  const lists: HistoryEntry[][] = [[...ownSeen.values()]];
  try {
    for (const f of listDirFiles(INTENT_OPS_DIR)) {
      const h = parseHistoryFile(f.body);
      if (h) lists.push(h.entries);
    }
  } catch (e) { console.error('[yCal intents] history read failed', e); }
  const all = unionEntries(lists);
  const me = device();
  if (me) for (const e of all) if (parseEntryId(e.id).device === me) ownSeen.set(e.id, e);
  return all;
}

/**
 * Append one entry to this device's history. Never throws; an unreadable own
 * file defers the write. Returns false when the entry could not be recorded
 * at all (the step is in effect but can't be undone).
 */
function record(entry: Omit<HistoryEntry, 'id' | 't'>): boolean {
  // A command that changed nothing is not history; an Apply / undo / redo
  // always gets its entry (the tab waits for the history to grow).
  if (!entry.changes.length && entry.kind === 'command') return true;
  try {
    if (failNextRecordForTests) { failNextRecordForTests = false; throw new Error('test: history write failed'); }
    const dev = ownDirFileName().replace(/\.json$/, '');
    const all = readAllEntries();
    const high = getOwnDirSeqHigh(INTENT_OPS_DIR);
    if (high > 0 || all.some((e) => parseEntryId(e.id).device === dev)) wroteBefore = true;
    const seq = Math.max(nextEntrySeq(all, dev), high + 1);
    const full: HistoryEntry = { ...entry, id: `${dev}:${seq}`, t: Date.now() };
    ownSeen.set(full.id, full);
    ownPending.push(full);
    raiseOwnDirSeqHigh(INTENT_OPS_DIR, seq);
    flushOwn();
    return true;
  } catch (e) {
    console.error('[yCal intents] history not recorded', e);
    return false;
  }
}

// Which of this device's files (`<id>.json` or a segment `<id>.<n>.json`)
// this process appends to, and whether this device ever wrote history.
let ownTarget: string | null = null;
let wroteBefore = false;
let failNextRecordForTests = false;

const segNo = (name: string): number => Number(/\.(\d+)\.json$/.exec(name)?.[1] ?? 0);

/** The newest readable own file (a segment beats the base), or the base name. */
function pickOwnTarget(): string {
  const own = listDirFiles(INTENT_OPS_DIR).filter((f) => isOwnDirName(f.name) && parseHistoryFile(f.body));
  own.sort((a, b) => segNo(b.name) - segNo(a.name));
  return own[0]?.name ?? ownDirFileName();
}

function flushOwn(): void {
  if (!ownPending.length) return;
  const dev = ownDirFileName().replace(/\.json$/, '');
  let target = ownTarget ?? pickOwnTarget();
  const r = readOwnDirFileStrict(INTENT_OPS_DIR, target);
  if (r.status === 'placeholder' || r.status === 'unreadable') return; // iCloud may still bring it back: never overwrite
  const disk = r.status === 'ok' ? parseHistoryFile(r.body) : null;
  if (r.status === 'ok' && !disk) return; // not ours to rewrite (corrupt / unknown format)
  // Missing but this device wrote before (or we wrote this very file): it may
  // only be unlisted yet (a new Mac, iCloud still syncing). Never overwrite
  // it — start a new segment; readers union all of a device's segments.
  if (r.status === 'missing' && (wroteBefore || ownTarget === target)) {
    let n = Math.max(Date.now(), segNo(target) + 1);
    while (readOwnDirFileStrict(INTENT_OPS_DIR, ownDirSegmentName(n)).status !== 'missing') n++;
    target = ownDirSegmentName(n);
  }
  const mine = [...ownSeen.values()].filter((e) => parseEntryId(e.id).device === dev);
  const entries = unionEntries([disk?.entries ?? [], mine, ownPending]);
  writeOwnDirFile(INTENT_OPS_DIR, serializeHistoryFile({ version: 2, device: dev, entries }), target);
  ownTarget = target;
  wroteBefore = true;
  ownPending = [];
}

// ── commands ──────────────────────────────────────────────────────────────

type Result = { ok: true; state: IntentState; id?: string; notice?: string; unrecorded?: true } | { ok: false; error: string };

// goal / description are descriptive text, not tree structure: written as
// plain LWW fields, never recorded in the history (no entry, no undo-stack
// slot, redo kept, no timeline marker). Their own undo is the input's ⌘Z.
const TREE_COMMANDS = new Set(['create', 'rename', 'move', 'color', 'archive', 'reorder']);

/** Validate + stamp one command. `create` gets its id here when absent. */
export function runIntentCommand(cmd: IntentCommand): Result {
  // Unreadable file + nothing in memory: refuse rather than commit a file
  // holding only this command's entries over the real one.
  if (intentsFile.isBlocked() || assignFile.isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  ensureUpgradeBackup();
  const base: IntentState = { intents: intentsFile.get(), assign: assignFile.get() };
  const c: IntentCommand = cmd.type === 'create' && !cmd.id ? { ...cmd, id: newIntentId() } : cmd;
  const r = applyIntentCommand(base, c, Date.now());
  if (!r.ok) return r;
  intentsFile.commit(r.state.intents);
  assignFile.commit(r.state.assign);
  if (TREE_COMMANDS.has(c.type)) {
    const body = commandBody(c, r.state.intents);
    record({ kind: 'command', ...(body ? { ops: [body] } : {}), changes: diffChanges('i', base.intents, r.state.intents, touchedKeys(base.intents, r.state.intents)) });
  }
  return { ok: true, state: withAlias(r.state), ...(c.type === 'create' ? { id: c.id } : {}) };
}

/**
 * The intents tab's Apply: the draft becomes ordinary LWW writes, in order,
 * refused whole if any part is invalid. `carry` (fork "bring meetings"):
 * each request moves a meeting from a fork's parent to that fork — a plain
 * event-intents.json write. One history entry records every changed key.
 */
export function applyIntentGroup(bodies: unknown, carry?: unknown): Result {
  if (!Array.isArray(bodies) || bodies.length === 0) return { ok: false, error: 'nothing to apply' };
  if (!bodies.every(isIntentOpBody)) return { ok: false, error: 'invalid op in batch' };
  if (carry !== undefined && carry !== null && !Array.isArray(carry)) return { ok: false, error: 'invalid meetings to bring' };
  if (intentsFile.isBlocked() || assignFile.isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  ensureUpgradeBackup();
  const ops = bodies as IntentOpBody[];
  const reqs = (carry ?? []) as CarryRequest[];
  const forks = new Map<string, string | null>();
  for (const b of ops) if (b.kind === 'fork') forks.set(b.node, b.parent);
  for (const r of reqs) {
    if (!r || typeof r !== 'object' || !forks.has(r.to) || forks.get(r.to) !== r.from) return { ok: false, error: 'meetings can only be brought from a fork’s parent' };
  }
  const before = { intents: intentsFile.get(), assign: assignFile.get() };
  const now = Date.now();
  const tx = translateGroup(before.intents, ops, now);
  if (!tx.ok) return tx;
  let assign = before.assign;
  if (reqs.length) {
    const ci = carryItems(before.assign, reqs, aliasFromLww(before.intents));
    if (!ci.ok) return ci;
    assign = applyLwwOps(before.assign, ci.items.map((i) => ({ key: i.key, value: i.next })), now);
  }
  intentsFile.commit(tx.intents);
  if (assign !== before.assign) assignFile.commit(assign);
  const changes: HistoryChange[] = [
    ...diffChanges('i', before.intents, tx.intents, touchedKeys(before.intents, tx.intents)),
    ...diffChanges('a', before.assign, assign, touchedKeys(before.assign, assign)),
  ];
  const recorded = record({ kind: 'group', ops, changes });
  const id = recorded ? [...ownSeen.values()].filter((e) => e.kind === 'group').sort((a, b) => parseEntryId(b.id).seq - parseEntryId(a.id).seq)[0]?.id : undefined;
  // `unrecorded`: the writes are in effect, but this step has no history
  // entry — the tab must not wait for the history to grow, and says so.
  return { ok: true, state: withAlias({ intents: tx.intents, assign }), ...(id ? { id } : {}), ...(recorded ? {} : { unrecorded: true as const }) };
}

function revert(target: string, dir: 'undo' | 'redo', all: HistoryEntry[]): Result {
  const entry = all.find((e) => e.id === target);
  if (!entry) return { ok: false, error: dir === 'undo' ? 'nothing to undo' : 'nothing to redo' };
  if (intentsFile.isBlocked() || assignFile.isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  ensureUpgradeBackup();
  const r = revertEntry(intentsFile.get(), assignFile.get(), revertibleChanges(entry), dir, Date.now());
  intentsFile.commit(r.intents);
  assignFile.commit(r.assign);
  record({ kind: dir, target, changes: r.applied, ...(r.kept.length ? { kept: r.kept.length } : {}) });
  const hidden = dir === 'undo' ? hiddenChildrenNotice(hiddenChildrenCount(r.intents, entry, r.applied)) : undefined;
  const notice = [keptNotice(r.kept), hidden].filter(Boolean).join(' · ') || undefined;
  return { ok: true, state: withAlias({ intents: r.intents, assign: r.assign }), ...(notice ? { notice } : {}) };
}

/**
 * ⌘Z on an empty draft: revert THIS device's newest Apply / command. With
 * `target` (the intents tab passes a group it applied) it must be that
 * newest one. Keys edited since are kept and counted in `notice`.
 */
export function undoIntentOp(target?: unknown): Result {
  if (target !== undefined && target !== null && typeof target !== 'string') return { ok: false, error: 'nothing to undo' };
  const me = device();
  if (!me) return { ok: false, error: 'nothing to undo' };
  const all = readAllEntries();
  const top = undoStacks(all, me).done.at(-1);
  if (!top || (target && target !== top)) return { ok: false, error: 'nothing to undo' };
  return revert(top, 'undo', all);
}

/** ⇧⌘Z: re-apply THIS device's newest undone step (when no own edit followed). */
export function redoIntentOp(): Result {
  const me = device();
  if (!me) return { ok: false, error: 'nothing to redo' };
  const all = readAllEntries();
  const top = undoStacks(all, me).redo.at(-1);
  if (!top) return { ok: false, error: 'nothing to redo' };
  return revert(top, 'redo', all);
}

/** History entries + the current files they walk back from. Never writes. */
export function getIntentHistory(): IntentHistory {
  const entries = readAllEntries();
  const me = device();
  const st = me ? undoStacks(entries, me) : { done: [], redo: [] };
  return {
    entries,
    intents: intentsFile.peek().file,
    assign: assignFile.peek().file,
    canUndo: st.done.length > 0,
    canRedo: st.redo.length > 0,
  };
}

/**
 * Fold a remote body (Drive pull, or the iCloud watcher's re-read) in and
 * write the union back. `changed` = the caller should push the union back.
 * Listeners (→ IntentsChanged) hear about it whenever what this process
 * holds moved — on BOTH paths.
 */
export function ingestRemoteIntents(filename: string, body: string): { file: LwwFile; changed: boolean } {
  const store = filename === INTENTS_FILE ? intentsFile : assignFile;
  const r = store.ingestRemote(body);
  if (r.movedLocal) announce(getIntentState());
  return { file: r.file, changed: r.changed };
}

/** A peer's history file arrived: the timeline should re-read (the state itself is unchanged). */
export function ingestRemoteIntentOps(): void {
  try { flushOwn(); } catch (e) { console.error('[yCal intents] history flush failed', e); }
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
  ownSeen.clear();
  ownPending = [];
  ownTarget = null;
  wroteBefore = false;
}

/** Tests only: make the next history write fail (the Apply still lands). */
export function __failNextHistoryWriteForTests(): void { failNextRecordForTests = true; }
