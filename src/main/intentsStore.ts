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
// Two guards beyond the notes overlay's:
//   - a file that is on disk but unreadable (iCloud's 0-byte placeholder,
//     a half-written body) while this process holds no authoritative copy
//     yet BLOCKS writes: a command is refused with an error instead of
//     committing a file that holds only the new entry over the real one;
//   - `peekIntentState` is a read that never writes (the CLI uses it).
//
// Neither file exists until the user creates the first intent; with no
// file, the whole feature is invisible. Nothing here talks to Google.

import {
  EVENT_INTENTS_FILE, INTENTS_FILE, applyIntentCommand, emptyLww, lwwSignature, mergeLww,
  newIntentId, normalizeLww, type IntentCommand, type IntentState, type LwwFile,
} from '@shared/intents';
import { readJsonStrict, writeJson } from './cloudStore';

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

export function getIntentState(): IntentState {
  return { intents: intentsFile.get(), assign: assignFile.get() };
}

/** Read without ever writing to disk (the CLI's path). */
export function peekIntentState(): IntentState {
  return { intents: intentsFile.peek().file, assign: assignFile.peek().file };
}

function announce(s: IntentState): void {
  for (const fn of listeners) {
    try { fn(s); } catch (e) { console.error('[yCal intents] listener failed', e); }
  }
}

/** Validate + stamp one command. `create` gets its id here when absent. */
export function runIntentCommand(
  cmd: IntentCommand,
): { ok: true; state: IntentState; id?: string } | { ok: false; error: string } {
  // Unreadable file + nothing in memory: refuse rather than commit a file
  // holding only this command's entries over the real one.
  if (intentsFile.isBlocked() || assignFile.isBlocked()) return { ok: false, error: CORRUPT_ERROR };
  const base = getIntentState();
  const c: IntentCommand = cmd.type === 'create' && !cmd.id ? { ...cmd, id: newIntentId() } : cmd;
  const r = applyIntentCommand(base, c, Date.now());
  if (!r.ok) return r;
  intentsFile.commit(r.state.intents);
  assignFile.commit(r.state.assign);
  return { ok: true, state: r.state, ...(c.type === 'create' ? { id: c.id } : {}) };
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
}
