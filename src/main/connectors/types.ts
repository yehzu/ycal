// yCal — connector interface: a place messages are sent to from an intent.
//
// A source does three things for the rest of yCal: send one message, read the
// replies, and give the link back to a message. Everything else — which
// replies belong to which row, what is synced, drafts, never sending twice,
// the screens — is shared (@shared/connectors, connectorService.ts) and knows
// no source by name. The other members are about being connected at all.
//
// Adding one (LINE next): implement this, register it in `index.ts`, give the
// renderer an icon for its id. See slack.ts, and fake.ts for the smallest one.

import type { ConnectorProblem, ConnectorTarget, FoundMessage, ReplyScope, ReplyWatch } from '@shared/connectors';

export interface ConnectorAccount {
  /** The source's id of the workspace / account space. Part of every key. */
  workspace: string;
  workspaceName: string;
  userName: string;
  /** Permissions the key lacks. Empty = everything works. */
  missing: string[];
}

export interface ConnectorChat { chat: string; scope: ReplyScope }

export interface ReadMessage extends FoundMessage {
  mine: boolean;
  author: string | null;
  text: string;
  deleted: boolean;
}

export interface Connector {
  readonly id: string;
  readonly name: string;

  // ── the three ──
  /** Resolves only when the source confirmed it. Throws ConnectorError; `sent` says whether it may have gone out. */
  send(chat: ConnectorChat, text: string, opts: { thread: string | null }): Promise<FoundMessage>;
  /**
   * The conversation of one row: what was sent and what came back, texts
   * included. A sent or known message missing from the answer is deleted there.
   */
  fetchReplies(watch: ReplyWatch): Promise<ReadMessage[]>;
  /** The https link that opens this message at the source. */
  link(chat: string, id: string, thread: string | null): string;

  // ── being connected ──
  hasKey(): boolean;
  /** Stored encrypted, on this Mac only. null forgets it. */
  setKey(key: string | null): void;
  /** Asks the source who the key belongs to and what it may do. */
  check(): Promise<ConnectorAccount>;
  targets(): Promise<ConnectorTarget[]>;
  /** The chat behind a target (opens the direct chat if need be; the other side sees nothing). */
  open(target: ConnectorTarget): Promise<ConnectorChat>;
  chatName(chat: string): Promise<string | null>;
  /**
   * Did this text go out since `since`? Asked after a send whose answer never
   * came. null = not there; throws when it can't tell.
   */
  findSent(chat: ConnectorChat, text: string, opts: { thread: string | null; since: number; known: ReadonlySet<string> }): Promise<FoundMessage | null>;
}

export class ConnectorError extends Error {
  /** `no`: certainly not sent. `unknown`: it may have gone out. Only `send` answers `unknown`. */
  readonly sent: 'no' | 'unknown';
  readonly needed: string[];
  readonly retryAfterMs: number;
  constructor(readonly kind: ConnectorProblem, detail: string, o: { sent?: 'no' | 'unknown'; needed?: string[]; retryAfterMs?: number } = {}) {
    super(detail);
    this.name = 'ConnectorError';
    this.sent = o.sent ?? 'no';
    this.needed = o.needed ?? [];
    this.retryAfterMs = o.retryAfterMs ?? 0;
  }
}

export const asConnectorError = (e: unknown): ConnectorError =>
  (e instanceof ConnectorError ? e : new ConnectorError('error', e instanceof Error ? e.message : String(e), { sent: 'unknown' }));
