// Messages written but not (known to be) sent: this Mac only, encrypted, gone
// once sent. The only message text yCal ever writes to disk — and it is the
// user's own. Electron-free: the encrypted file comes in as a port.
//
// A draft is on disk as `sending` BEFORE the source is asked to send it. So a
// quit in between leaves something to check, never something to send again.

import type { ConnectorDraftInput, ConnectorDraftState, ConnectorDraftView, FoundMessage } from '@shared/connectors';
import type { LwwOp } from '@shared/intents';
import type { ConnectorChat } from './connectors/types';

export interface Attempt {
  /** `user`: who it was sent as. Only the same account can tell whether it is there. */
  source: string; workspace: string; user: string; chat: ConnectorChat; thread: string | null;
  since: number;
  /** The first time the source could be asked and didn't have it: `at` by this Mac's clock; what comes after `until` (the source's) is something else. */
  looked?: { at: number; until: number };
}

export interface StoredDraft extends ConnectorDraftInput {
  state: ConnectorDraftState;
  problem: ConnectorDraftView['problem'];
  /** Set from the moment it is being sent: where, and since when (`since` by the source's clock). */
  attempt?: Attempt;
  /**
   * An attempt that was given up as "not there". It can still turn up, so
   * before anything is sent again it is looked for once more.
   */
  tried?: Attempt & { text: string; target: ConnectorDraftInput['target'] };
  /** Sent, but connector-refs.json could not be written yet. */
  sent?: { message: FoundMessage; ops: LwwOp[] };
}

export interface DraftsFile {
  /** null: there is none. Throws when it can't be read right now. */
  read(): string | null;
  write(body: string): void;
  /** Move a file that will never be readable out of the way (kept, not deleted). */
  setAside(): void;
}

export class ConnectorDrafts {
  private byId: Map<string, StoredDraft> | null = null;
  constructor(private readonly file: DraftsFile) {}

  private load(): Map<string, StoredDraft> {
    if (this.byId) return this.byId;
    const body = this.file.read(); // throws when it can't be read: then nothing is written over it
    let list: StoredDraft[] = [];
    if (body) {
      // The parser's own message would quote the text, so it goes no further.
      try { list = (JSON.parse(body) as { drafts?: StoredDraft[] }).drafts ?? []; } catch { this.file.setAside(); }
    }
    this.byId = new Map(list.map((d) => [d.id, d]));
    return this.byId;
  }

  all(): StoredDraft[] { return [...this.load().values()]; }
  get(id: string): StoredDraft | undefined { return this.load().get(id); }

  /** On disk when this returns; throws (and changes nothing) when it can't be. */
  put(d: StoredDraft): void { this.save((m) => m.set(d.id, d)); }
  delete(id: string): void { if (this.load().has(id)) this.save((m) => m.delete(id)); }

  private save(change: (m: Map<string, StoredDraft>) => void): void {
    const next = new Map(this.load());
    change(next);
    this.file.write(JSON.stringify({ version: 1, drafts: [...next.values()] }));
    this.byId = next;
  }
}
