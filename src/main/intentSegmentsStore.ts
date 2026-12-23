// intent-segments.json: which part of a format meeting's note belongs to which
// intent (@shared/intentSegments says what is in it and why a split cannot
// undo a correction). cloudStore-routed and Drive-synced, merged per entry
// with clocks (lwwStore); main is the only stamper. With the switch off the
// file is not created, read, merged, pulled or pushed.

import { INTENT_SEGMENTS_FILE, applySplitOps } from '@shared/intentSegments';
import { emptyLww, type LwwFile, type LwwOp } from '@shared/intents';
import { LwwStore } from './lwwStore';
import { getUiSettings } from './settings';

export { INTENT_SEGMENTS_FILE };

const store = new LwwStore(INTENT_SEGMENTS_FILE);
const listeners = new Set<() => void>();

/** The switch: `ycal config set intentSplit.enabled true`. Default off. */
export const intentSplitOn = (): boolean => getUiSettings().intentSplit?.enabled === true;

export const getIntentSegments = (): LwwFile => (intentSplitOn() ? store.get() : emptyLww());

/** False while off, or while the file is there but can't be read yet (iCloud). */
export const canSaveIntentSegments = (): boolean => intentSplitOn() && !store.isBlocked();

/** False: as above — nothing was written. */
export function commitIntentSegments(ops: readonly LwwOp[], now = Date.now()): boolean {
  if (!canSaveIntentSegments()) return false;
  if (ops.length) store.commit(applySplitOps(store.get(), ops, now));
  return true;
}

/** A remote copy (Drive pull, or the iCloud watcher's re-read). `changed`: push the union back. */
export function ingestRemoteIntentSegments(body: string): { file: LwwFile; changed: boolean } {
  if (!intentSplitOn()) return { file: emptyLww(), changed: false };
  const r = store.ingestRemote(body);
  if (r.movedLocal) for (const fn of listeners) { try { fn(); } catch (e) { console.error('[yCal split] listener failed', e); } }
  return { file: r.file, changed: r.changed };
}

export function onRemoteIntentSegments(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
