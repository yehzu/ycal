// connector-refs.json: which messages belong to which intent (@shared/connectors
// says what is in it, and that no message text ever is). cloudStore-routed and
// Drive-synced, merged per entry with clocks (lwwStore); main is the only
// stamper. The file does not exist until the first message is sent.

import { CONNECTOR_REFS_FILE, applyRefOps } from '@shared/connectors';
import type { LwwFile, LwwOp } from '@shared/intents';
import { LwwStore } from './lwwStore';
import { getUiSettings } from './settings';

export { CONNECTOR_REFS_FILE };

const store = new LwwStore(CONNECTOR_REFS_FILE);
const listeners = new Set<() => void>();
/** The last write failed: memory holds what the disk doesn't. The store repairs that by itself only once the file exists. */
let unsaved = false;

/** The switch. Off, the file is not merged, written, pulled or pushed: it stays as it is. */
export const connectorsOn = (): boolean => getUiSettings().connectors?.enabled === true;

export const getConnectorRefs = (): LwwFile => store.get();

/**
 * True: everything filed so far is on disk (no ops: it only makes sure of
 * that). False when the file is there but can't be read yet (iCloud): nothing
 * was written. Throws when the write fails.
 */
export function commitConnectorRefs(ops: readonly LwwOp[], now = Date.now()): boolean {
  if (store.isBlocked()) return false;
  if (ops.length || unsaved) {
    unsaved = true;
    store.commit(applyRefOps(store.get(), ops, now));
    unsaved = false;
  }
  return true;
}

/** A remote copy (Drive pull, or the iCloud watcher's re-read). `changed`: push the union back. */
export function ingestRemoteConnectorRefs(body: string): { file: LwwFile; changed: boolean } {
  if (!connectorsOn()) return { file: store.peek().file, changed: false };
  const r = store.ingestRemote(body);
  if (r.movedLocal) for (const fn of listeners) { try { fn(); } catch (e) { console.error('[yCal connectors] listener failed', e); } }
  return { file: r.file, changed: r.changed };
}

export function onRemoteConnectorRefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
