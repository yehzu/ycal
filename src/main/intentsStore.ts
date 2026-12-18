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
// Neither file exists until the user creates the first intent; with no
// file, the whole feature is invisible. Nothing here talks to Google.

import {
  EVENT_INTENTS_FILE, INTENTS_FILE, applyIntentCommand, emptyLww, lwwSignature, mergeLww,
  newIntentId, normalizeLww, type IntentCommand, type IntentState, type LwwFile,
} from '@shared/intents';
import { readJsonStrict, writeJson } from './cloudStore';

class LwwStore {
  private authoritative: LwwFile | null = null;
  constructor(readonly filename: string) {}

  private reconcileDisk(): LwwFile {
    const res = readJsonStrict<LwwFile>(this.filename);
    if (res.status === 'corrupt') return this.authoritative ?? emptyLww();
    const disk = res.data ? normalizeLww(res.data) : emptyLww();
    const merged = mergeLww(this.authoritative ?? disk, disk);
    this.authoritative = merged;
    if (res.data && lwwSignature(merged) !== lwwSignature(disk)) writeJson(this.filename, merged);
    return merged;
  }

  get(): LwwFile { return this.reconcileDisk(); }

  commit(next: LwwFile): void {
    this.authoritative = next;
    // Never create the file for nothing (a zero-intent Mac stays clean);
    // writeJson itself skips a body equal to what is on disk.
    if (Object.keys(next.entries).length === 0 && readJsonStrict(this.filename).status === 'missing') return;
    writeJson(this.filename, next);
  }

  ingestRemote(body: string): { file: LwwFile; changed: boolean; movedLocal: boolean } {
    const base = this.reconcileDisk();
    let remote: LwwFile;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (!parsed || typeof parsed !== 'object') return { file: base, changed: false, movedLocal: false };
      remote = normalizeLww(parsed);
    } catch {
      return { file: base, changed: false, movedLocal: false };
    }
    const merged = mergeLww(base, remote);
    const movedLocal = lwwSignature(merged) !== lwwSignature(base);
    if (movedLocal) { this.authoritative = merged; writeJson(this.filename, merged); }
    else this.authoritative = merged;
    return { file: merged, changed: movedLocal || lwwSignature(merged) !== lwwSignature(remote), movedLocal };
  }
}

const intentsFile = new LwwStore(INTENTS_FILE);
const assignFile = new LwwStore(EVENT_INTENTS_FILE);
const listeners = new Set<(s: IntentState) => void>();

export { INTENTS_FILE, EVENT_INTENTS_FILE };

export function getIntentState(): IntentState {
  return { intents: intentsFile.get(), assign: assignFile.get() };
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
 * Listeners hear about it when the local content moved.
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
