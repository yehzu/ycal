// Connectors (messages sent from an intent, and their replies) — the pure part.
//
// `connector-refs.json` says WHICH messages belong to an intent and nothing
// about what they say: the text, the people's names and the chat's name stay
// at the source (Slack), and every Mac reads them from there itself. No text
// field exists in a ref on purpose; `refValue` is the only writer of one.
//
// The file is an LWW file like intents.json (@shared/intents), keys:
//   m|<source>|<workspace>|<chat>|<message id>  one message (a ref)
//   x|<message key>                             taken off the page by the user
//   r|<row>|intent                              { id } or { none: true }
//   r|<row>|stopped                             { at }: no replies after this
//   r|<row>|seen                                { at }: newest message seen
//   r|<row>|read                                { at }: a direct chat's days up to
//                                                here were read after they were over
// A row is one conversation started from yCal; its key is the key of the
// first message sent.
//
// What keeps three Macs the same:
//   - a message's key is the source's own id, so whoever reads it writes the
//     same entry; an entry that exists is never written again;
//   - "taken off" is its own key, which reading replies never writes, so a
//     Mac that finds the message again cannot bring it back;
//   - which row a reply belongs to is COMPUTED here from the refs, never
//     stored, so it cannot differ between Macs with the same file;
//   - every time compared is the source's, never a Mac's clock.

import { applyLwwOps, normalizeLww, type LwwFile, type LwwOp } from './intents';

export const CONNECTOR_REFS_FILE = 'connector-refs.json';
/** How long after each message you send a direct chat's replies are taken in. */
export const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * Which replies count. `thread`: only those in the thread of the message sent
 * (a channel). `day`: whatever the other side says within a day (a direct chat).
 */
export type ReplyScope = 'thread' | 'day';

export interface MessageRef {
  key: string;
  source: string;
  workspace: string;
  chat: string;
  /** The source's own message id. */
  id: string;
  dir: 'out' | 'in';
  scope: ReplyScope;
  /** When it was sent, by the source's clock (ms). */
  at: number;
  /** Id of the thread's first message, when this is inside a thread. */
  thread: string | null;
  /** The source's id of who wrote it. */
  by: string | null;
  /** https link back to the message. */
  link: string;
  /** Out only: the row it belongs to. */
  row: string | null;
  /** Out only: the draft it was (a random id), so that draft is never taken for unsent. */
  draft: string | null;
}

export interface ConnectorRow {
  key: string;
  source: string;
  workspace: string;
  chat: string;
  scope: ReplyScope;
  /** As stored: a merged intent's id must still go through resolveAlias. */
  intentId: string;
  /** The first message's time. Never moves. */
  at: number;
  messages: MessageRef[];
  unseen: number;
  /** Replies are not taken in right now (Stop, with nothing sent since). */
  stopped: boolean;
  /** Direct chats: until when replies are taken in. Null for threads. */
  until: number | null;
  /** Direct chats: days ending by then need no more reading, on any Mac. */
  readTo: number;
}

/** What to read from the source for one row. */
export interface ReplyWatch {
  row: string;
  chat: string;
  scope: ReplyScope;
  /** Messages sent from yCal to read around, oldest first (a thread's first message leads). */
  sent: Array<{ id: string; at: number }>;
}

// ── keys ──────────────────────────────────────────────────────────────────

const enc = (s: string): string => encodeURIComponent(s);
const dec = (s: string): string | null => { try { return decodeURIComponent(s); } catch { return null; } };

export function messageKey(source: string, workspace: string, chat: string, id: string): string {
  return ['m', enc(source), enc(workspace), enc(chat), enc(id)].join('|');
}

export function parseMessageKey(key: string): { source: string; workspace: string; chat: string; id: string } | null {
  const p = key.split('|');
  if (p.length !== 5 || p[0] !== 'm') return null;
  const [source, workspace, chat, id] = p.slice(1).map(dec);
  return source && workspace && chat && id ? { source, workspace, chat, id } : null;
}

const removedKey = (key: string): string => `x|${key}`;
const rowKey = (row: string, field: 'intent' | 'stopped' | 'seen' | 'read'): string => `r|${row}|${field}`;

// ── reading ───────────────────────────────────────────────────────────────

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
/** Only an https link is ever opened: the file is synced, so not trusted. */
export function safeLink(v: unknown): string {
  if (typeof v !== 'string') return '';
  try { return new URL(v).protocol === 'https:' ? v : ''; } catch { return ''; }
}

/** The one place a ref is written, so no text can slip into the synced file. */
export function refValue(r: Omit<MessageRef, 'key' | 'source' | 'workspace' | 'chat' | 'id'>): Record<string, unknown> {
  return {
    dir: r.dir, scope: r.scope, at: r.at, link: r.link,
    ...(r.thread ? { thread: r.thread } : {}),
    ...(r.by ? { by: r.by } : {}),
    ...(r.dir === 'out' && r.row ? { row: r.row } : {}),
    ...(r.dir === 'out' && r.draft ? { draft: r.draft } : {}),
  };
}

function readRef(key: string, raw: unknown): MessageRef | null {
  const id = parseMessageKey(key);
  if (!id || !raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if ((v.dir !== 'out' && v.dir !== 'in') || (v.scope !== 'thread' && v.scope !== 'day') || !finite(v.at)) return null;
  return {
    key, ...id, dir: v.dir, scope: v.scope, at: v.at,
    thread: text(v.thread), by: text(v.by), link: safeLink(v.link),
    row: v.dir === 'out' ? (text(v.row) ?? key) : null,
    draft: v.dir === 'out' ? text(v.draft) : null,
  };
}

const byTime = (a: MessageRef, b: MessageRef): number => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export interface RefIndex {
  refs: Map<string, MessageRef>;
  /** Rows by key: what was sent, and the row's own fields. */
  rows: Map<string, { sent: MessageRef[]; intentId: string | null; stoppedAt: number | null; seenAt: number; readTo: number }>;
  removed: Set<string>;
}

export function indexRefs(raw: unknown): RefIndex {
  const { entries } = normalizeLww(raw);
  const refs = new Map<string, MessageRef>();
  const removed = new Set<string>();
  const rows: RefIndex['rows'] = new Map();
  for (const [k, e] of Object.entries(entries)) {
    if (e.v === undefined) continue;
    if (k.startsWith('m|')) { const r = readRef(k, e.v); if (r) refs.set(k, r); } else if (k.startsWith('x|')) removed.add(k.slice(2));
  }
  for (const r of refs.values()) {
    if (!r.row) continue;
    // A row whose first message isn't here yet (still syncing) waits for it:
    // its time and its thread are that message's.
    const first = refs.get(r.row);
    if (!first || first.dir !== 'out' || first.chat !== r.chat || first.source !== r.source || first.workspace !== r.workspace) continue;
    const row = rows.get(r.row);
    if (row) row.sent.push(r); else rows.set(r.row, { sent: [r], intentId: null, stoppedAt: null, seenAt: 0, readTo: 0 });
  }
  const field = (row: string, f: 'intent' | 'stopped' | 'seen' | 'read'): Record<string, unknown> => {
    const v = entries[rowKey(row, f)]?.v;
    return v && typeof v === 'object' ? v as Record<string, unknown> : {};
  };
  for (const [key, row] of rows) {
    row.sent.sort(byTime);
    row.intentId = text(field(key, 'intent').id);
    const stopped = field(key, 'stopped').at;
    row.stoppedAt = finite(stopped) ? stopped : null;
    const seen = field(key, 'seen').at;
    row.seenAt = finite(seen) ? seen : 0;
    const read = field(key, 'read').at;
    row.readTo = finite(read) ? read : 0;
  }
  return { refs, rows, removed };
}

// ── which row a reply belongs to ──────────────────────────────────────────

type Reply = Pick<MessageRef, 'source' | 'workspace' | 'chat' | 'at' | 'thread'>;

/** The newest message sent in this row before `at`, if replies were still on. */
function openSend(row: { sent: MessageRef[]; stoppedAt: number | null }, at: number): MessageRef | null {
  const last = row.sent.filter((s) => s.at < at).at(-1);
  if (!last) return null;
  // Stopped: only sending again starts it over.
  return row.stoppedAt !== null && at > row.stoppedAt && last.at <= row.stoppedAt ? null : last;
}

/**
 * The row that takes this reply in, or null.
 * Thread rows take what is said in their thread, with no time limit.
 * Direct chats take what is said within a day of a message sent. The same
 * person written to from two intents: the reply goes to the message sent
 * last before it, only there — unless it was typed in the thread under an
 * earlier one, which says itself what it answers.
 */
export function rowForReply(ix: RefIndex, r: Reply): string | null {
  const same = (m: MessageRef): boolean => m.source === r.source && m.workspace === r.workspace && m.chat === r.chat;
  if (r.thread) {
    for (const [key, row] of ix.rows) {
      const hit = row.sent.find((s) => same(s) && s.id === r.thread);
      if (!hit) continue;
      const open = openSend(row, r.at);
      if (!open) return null;
      return hit.scope === 'thread' || r.at - open.at <= REPLY_WINDOW_MS ? key : null;
    }
  }
  let best: { key: string; m: MessageRef } | null = null;
  for (const [key, row] of ix.rows) {
    for (const s of row.sent) {
      if (s.scope !== 'day' || !same(s) || s.at >= r.at) continue;
      if (!best || byTime(best.m, s) < 0) best = { key, m: s };
    }
  }
  if (!best || r.at - best.m.at > REPLY_WINDOW_MS) return null;
  return openSend(ix.rows.get(best.key)!, r.at) ? best.key : null;
}

/** Every row filed under an intent, newest first, with its messages in order. */
export function connectorRows(ix: RefIndex): ConnectorRow[] {
  const replies = new Map<string, MessageRef[]>();
  for (const r of ix.refs.values()) {
    if (r.dir !== 'in' || ix.removed.has(r.key)) continue;
    const row = rowForReply(ix, r);
    if (!row) continue;
    const l = replies.get(row);
    if (l) l.push(r); else replies.set(row, [r]);
  }
  const out: ConnectorRow[] = [];
  for (const [key, row] of ix.rows) {
    if (!row.intentId) continue;
    const first = ix.refs.get(key)!;
    const got = replies.get(key) ?? [];
    const lastSent = row.sent.at(-1)!;
    out.push({
      key, source: first.source, workspace: first.workspace, chat: first.chat, scope: first.scope,
      intentId: row.intentId,
      at: first.at,
      messages: [...row.sent, ...got].sort(byTime),
      unseen: got.filter((r) => r.at > row.seenAt).length,
      stopped: row.stoppedAt !== null && lastSent.at <= row.stoppedAt,
      until: first.scope === 'day' ? lastSent.at + REPLY_WINDOW_MS : null,
      readTo: row.readTo,
    });
  }
  return out.sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : 1));
}

export const sentIn = (row: ConnectorRow): MessageRef[] => row.messages.filter((m) => m.dir === 'out');

export const watchFor = (row: ConnectorRow, sent: readonly MessageRef[]): ReplyWatch =>
  ({ row: row.key, chat: row.chat, scope: row.scope, sent: sent.map((m) => ({ id: m.id, at: m.at })) });

/** A direct chat's days up to `at` were read after they were over. */
export const readOps = (row: string, at: number): LwwOp[] => [{ key: rowKey(row, 'read'), value: { at } }];

// ── writing ───────────────────────────────────────────────────────────────

export interface FoundMessage {
  id: string;
  at: number;
  thread: string | null;
  by: string | null;
  link: string;
}

/**
 * Replies read from the source → the refs not there yet. Never rewrites one.
 * `live`: is anything still filed under this intent? A chat read for one row
 * can hold a reply that belongs to another.
 */
export function replyOps(
  raw: unknown, where: { source: string; workspace: string; chat: string; scope: ReplyScope }, found: readonly FoundMessage[],
  live: (intentId: string) => boolean = () => true,
): LwwOp[] {
  const ix = indexRefs(raw);
  const ops = new Map<string, LwwOp>();
  for (const f of found) {
    const key = messageKey(where.source, where.workspace, where.chat, f.id);
    if (ix.refs.has(key) || ix.removed.has(key) || !finite(f.at)) continue;
    const row = rowForReply(ix, { ...where, at: f.at, thread: f.thread });
    const to = row && ix.rows.get(row)!.intentId;
    if (!to || !live(to)) continue;
    ops.set(key, { key, value: refValue({ dir: 'in', scope: where.scope, at: f.at, thread: f.thread, by: f.by, link: f.link, row: null, draft: null }) });
  }
  return [...ops.values()];
}

/** A message that went out. `row` null starts a new row, filed under `intentId`. */
export function sentOps(
  where: { source: string; workspace: string; chat: string; scope: ReplyScope }, sent: FoundMessage,
  to: { row: string } | { intentId: string }, draft: string | null = null,
): { row: string; ops: LwwOp[] } {
  const key = messageKey(where.source, where.workspace, where.chat, sent.id);
  const row = 'row' in to ? to.row : key;
  const ops: LwwOp[] = [{ key, value: refValue({ dir: 'out', scope: where.scope, at: sent.at, thread: sent.thread, by: sent.by, link: sent.link, row, draft }) }];
  if ('intentId' in to) ops.push({ key: rowKey(row, 'intent'), value: { id: to.intentId } });
  return { row, ops };
}

export type ConnectorCommand =
  /** Take one reply off the page. */
  | { type: 'remove'; message: string }
  /** Take the whole conversation off the intent. */
  | { type: 'unfile'; row: string }
  /** Take in no more replies, until you send again. */
  | { type: 'stop'; row: string }
  | { type: 'seen'; row: string };

export function connectorCommandOps(raw: unknown, cmd: ConnectorCommand): { ok: true; ops: LwwOp[] } | { ok: false; error: string } {
  const ix = indexRefs(raw);
  if (cmd.type === 'remove') {
    const r = ix.refs.get(cmd.message);
    if (!r) return { ok: false, error: 'unknown message' };
    if (r.dir === 'out') return { ok: false, error: 'only replies can be removed; use Remove from intent for the conversation' };
    return { ok: true, ops: ix.removed.has(r.key) ? [] : [{ key: removedKey(r.key), value: true }] };
  }
  const row = ix.rows.get(cmd.row);
  if (!row || !row.intentId) return { ok: false, error: 'unknown conversation' };
  if (cmd.type === 'unfile') return { ok: true, ops: [{ key: rowKey(cmd.row, 'intent'), value: { none: true } }] };
  const view = connectorRows(ix).find((r) => r.key === cmd.row)!;
  const at = view.messages.at(-1)!.at;
  if (cmd.type === 'stop') return { ok: true, ops: view.stopped ? [] : [{ key: rowKey(cmd.row, 'stopped'), value: { at } }] };
  return { ok: true, ops: at > row.seenAt ? [{ key: rowKey(cmd.row, 'seen'), value: { at } }] : [] };
}

export const applyRefOps = (raw: unknown, ops: readonly LwwOp[], now: number): LwwFile => applyLwwOps(raw, ops, now);

// ── when to read again ────────────────────────────────────────────────────

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** A day is over for good this long after it ends: a reply sent in its last second has arrived. */
export const OVER_AFTER_MS = 2 * MIN;

/**
 * How long after the last read a row is read again; null = not by itself
 * (coming on screen always reads it once). A direct chat goes on until its
 * last day has been read after it was over — also when yCal was closed at the
 * time. A thread has no end: read less and less often, for a year.
 */
export function readEvery(row: ConnectorRow, onScreen: boolean, now: number): number | null {
  if (row.stopped) return null;
  if (row.until !== null) {
    if (now <= row.until + OVER_AFTER_MS) return onScreen ? 30_000 : 5 * MIN;
    return row.readTo >= row.until ? null : 5 * MIN;
  }
  const idle = now - row.messages.at(-1)!.at;
  if (idle > 365 * DAY) return null;
  if (idle > 14 * DAY) return DAY;
  if (onScreen) return 30_000;
  return idle <= DAY ? 5 * MIN : 30 * MIN;
}

// ── what the renderer gets ────────────────────────────────────────────────

/** Why a source can't be used right now, on this Mac. */
export type ConnectorProblem =
  | 'not-connected'   // no key on this Mac
  | 'auth'            // the key was refused
  | 'scope'           // the key lacks a permission (`needed`)
  | 'offline'
  | 'rate'
  | 'rejected'        // the source said no (`detail`)
  | 'error';

export interface ConnectorSourceView {
  id: string;
  name: string;
  connected: boolean;
  problem: ConnectorProblem | null;
  needed: string[];
  /** The longest message it takes as one. */
  maxLength: number;
  /** Who you are there, and where (only while connected). */
  account: string | null;
  workspace: string | null;
}

export interface ConnectorMessageView {
  key: string;
  dir: 'out' | 'in';
  at: number;
  link: string;
  /** null: not read on this Mac yet, or it can't be. */
  author: string | null;
  text: string | null;
  deleted: boolean;
}

export interface ConnectorRowView {
  key: string;
  source: string;
  intentId: string;
  chatName: string | null;
  scope: ReplyScope;
  at: number;
  unseen: number;
  stopped: boolean;
  until: number | null;
  /** Why this conversation could not be read last time, if it couldn't. */
  problem: ConnectorProblem | null;
  messages: ConnectorMessageView[];
}

export interface ConnectorTarget {
  source: string;
  id: string;
  kind: 'person' | 'channel';
  name: string;
  detail?: string;
}

export interface ConnectorDraftInput {
  /** Made when the box opens, so a second click on Send is the same send. */
  id: string;
  intentId: string;
  /** Replying in a row, or null for a new message. */
  row: string | null;
  target: ConnectorTarget | null;
  text: string;
}

export type ConnectorDraftState = 'draft' | 'sending' | 'checking' | 'not-sent';

export interface ConnectorDraftView extends ConnectorDraftInput {
  state: ConnectorDraftState;
  problem: { kind: ConnectorProblem | 'not-found'; needed?: string[]; detail?: string; retryAt?: number } | null;
}

export interface ConnectorsView {
  enabled: boolean;
  sources: ConnectorSourceView[];
  rows: ConnectorRowView[];
  drafts: ConnectorDraftView[];
  /** Drafts that went out in this run, and the row each is in: a box still open on one is done. */
  sent: Record<string, string>;
}

export const CONNECTORS_OFF: ConnectorsView = { enabled: false, sources: [], rows: [], drafts: [], sent: {} };
