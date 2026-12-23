// Connectors, main side: sending from an intent, reading the replies, and what
// the renderer sees. Knows no source by name (src/main/connectors/types.ts) and
// no Electron: files, clock and settings come in as ports.
//
// Three promises, each easy to break without a sound:
//   - one press of Send is at most one message. The draft is on disk as
//     `sending` first; whatever the source didn't clearly refuse is looked for
//     there (`settle`) and never sent again by itself;
//   - no message text reaches the synced file: only refs are committed, and
//     texts live in `said`, in memory;
//   - off means off: with the setting off nothing is read, asked or written.

import {
  CONNECTORS_OFF, OVER_AFTER_MS, REPLY_WINDOW_MS, connectorCommandOps, connectorRows, indexRefs, messageKey, parseMessageKey, readEvery, readOps, replyOps, sentIn, sentOps, watchFor,
  type ConnectorCommand, type ConnectorDraftInput, type ConnectorDraftView, type ConnectorProblem, type ConnectorRow,
  type ConnectorSourceView, type ConnectorTarget, type ConnectorsView, type FoundMessage, type MessageRef,
} from '@shared/connectors';
import type { LwwFile, LwwOp } from '@shared/intents';
import type { ConnectorDrafts, StoredDraft } from './connectorDrafts';
import { asConnectorError, ConnectorError, type Connector, type ConnectorAccount } from './connectors/types';

export interface ServicePorts {
  enabled(): boolean;
  connectors: readonly Connector[];
  drafts: ConnectorDrafts;
  /** `commit` is true only when everything filed so far is on disk; `get` may be ahead of it after a failed write. */
  refs: { get(): LwwFile; commit(ops: readonly LwwOp[]): boolean };
  intentExists(id: string): boolean;
  /** As the intents are now: is this one (or the one it was merged into) there and not archived? */
  liveIntents(): (id: string) => boolean;
  now(): number;
  changed(): void;
}

export type SendResult = { ok: true; row: string } | { ok: false; draft: ConnectorDraftView | null; error: string };
type Done = { ok: true } | { ok: false; error: string };

/**
 * A message whose answer never came is "not there" only when it is still
 * missing this long after the first time the source could be asked — not after
 * the send began: the Mac may have slept, or yCal been closed, in between.
 */
export const SETTLE_AFTER_MS = 60_000;
/** …and one that turns up is looked for until this long after that first time. */
const LATE_MS = 10 * 60_000;
/** Reads per tick, so a long list of rows can't use up the source's limit. */
const READS_PER_TICK = 8;
/** …of which not on screen. */
const BACKGROUND_PER_TICK = 3;
/** How much of a direct chat is read at once, in days. Days that touch are one request, so also at most this many requests. */
const DAYS_PER_READ = 8;
/** A chat that can't be read rests this long; the others go on. */
const ROW_REST_MS = 5 * 60_000;
/** The longest draft kept. Far over what can be sent, so a paste can be cut down. */
const DRAFT_MAX = 100_000;

interface SourceState { account: ConnectorAccount | null; checkedAt: number; problem: ConnectorProblem | null; needed: string[]; until: number }

export class ConnectorService {
  private readonly said = new Map<string, { author: string | null; text: string; deleted: boolean }>();
  private readonly names = new Map<string, string | null>();
  private readonly lastRead = new Map<string, number>();
  private readonly state = new Map<string, SourceState>();
  private readonly sending = new Map<string, Promise<SendResult>>();
  /** Sent in this run, by draft: a late second press answers with the same row. */
  private readonly done = new Map<string, { row: string; text: string }>();
  /** Rows on screen, by key. */
  private onScreen: ReadonlySet<string> = new Set();
  /** Rows to read as soon as possible, until they have been: they just came on screen. */
  private readonly wanted = new Set<string>();
  /** Direct chats: messages sent whose day was read since its row came on screen… */
  private readonly loaded = new Set<string>();
  /** …and those whose day was read after it was over. */
  private readonly over = new Set<string>();
  private readonly rowRest = new Map<string, number>();
  /** Why a row could not be read last time. */
  private readonly rowProblem = new Map<string, ConnectorProblem>();
  /** Direct chats with older days still to read: they go on next round. */
  private readonly backlog = new Set<string>();
  /** Found or sent in this run, by message key → draft: one message is never two drafts. */
  private readonly claimed = new Map<string, string>();
  private ticking: Promise<void> | null = null;

  constructor(private readonly p: ServicePorts) {}

  // ── sources ──

  private source(id: string): Connector {
    const c = this.p.connectors.find((x) => x.id === id);
    if (!c) throw new ConnectorError('error', `unknown source ${id}`);
    return c;
  }
  private st(id: string): SourceState {
    let s = this.state.get(id);
    if (!s) this.state.set(id, s = { account: null, checkedAt: 0, problem: null, needed: [], until: 0 });
    return s;
  }
  /**
   * `s`: the state as it was when the request began — after connect or
   * disconnect a new one is in place, and what the old key ran into is not its.
   */
  private fail(s: SourceState, e: ConnectorError): void {
    if (e.kind === 'rejected') return; // about one chat, not the connection
    s.problem = e.kind;
    s.needed = e.needed;
    if (e.kind === 'auth') s.account = null;
    // The whole source rests only for what concerns all of it.
    const rest = e.kind === 'rate' ? Math.max(e.retryAfterMs, 1000) : e.kind === 'offline' ? 60_000 : e.kind === 'auth' ? 60 * 60_000 : 0;
    if (rest) s.until = this.p.now() + rest;
  }
  /** The source answered: what stood in the way before is over. */
  private fine(s: SourceState): void {
    if (s.problem && s.problem !== 'scope') { s.problem = s.account?.missing.length ? 'scope' : null; s.until = 0; }
  }
  /** Who the key belongs to: asked once, or again each minute while a permission is missing. Throws with the reason. */
  private async account(c: Connector): Promise<ConnectorAccount> {
    const s = this.st(c.id);
    if (!c.hasKey()) throw new ConnectorError('not-connected', 'not connected on this Mac');
    if (s.account && ((!s.account.missing.length && s.problem !== 'scope') || this.p.now() - s.checkedAt < 60_000)) return s.account;
    try {
      s.account = await c.check();
      s.checkedAt = this.p.now();
      s.problem = s.account.missing.length ? 'scope' : null;
      s.needed = s.account.missing;
      s.until = 0;
      return s.account;
    } catch (e) {
      const err = asConnectorError(e);
      this.fail(s, err);
      if (err.kind === 'error' || err.kind === 'scope') s.until = this.p.now() + 60_000;
      throw err;
    }
  }

  async connect(sourceId: string, key: string): Promise<Done> {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    try {
      const c = this.source(sourceId);
      const k = key.trim();
      if (!k) return { ok: false, error: 'refused' };
      let error: ConnectorProblem | null = null;
      let who: ConnectorAccount | null = null;
      try { who = await c.check(k); } catch (e) {
        error = asConnectorError(e).kind;
        // A key the source refuses is not kept, and the one before it is.
        if (error === 'auth') return { ok: false, error: 'refused' };
      }
      if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
      // Asked now, with no wait before the key changes.
      const under = this.underWay(sourceId);
      if (under.length && !who) return { ok: false, error: 'pending-unchecked' };
      if (under.some((a) => !a || !sameAccount(a, who!))) return { ok: false, error: 'pending' };
      c.setKey(k);
      this.startOver(sourceId);
      if (!error) await this.account(c).catch(() => undefined);
      this.p.changed();
      return error ? { ok: false, error } : { ok: true };
    } catch (e) { return { ok: false, error: asConnectorError(e).message }; }
  }

  disconnect(sourceId: string): Done {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    try {
      if (this.underWay(sourceId).length) return { ok: false, error: 'pending' };
      this.source(sourceId).setKey(null);
      this.startOver(sourceId);
      this.p.changed();
      return { ok: true };
    } catch (e) { return { ok: false, error: asConnectorError(e).message }; }
  }
  /**
   * The accounts messages of this source are being sent or checked with; null
   * = not known. While there are any, the account stays: with another one the
   * message would be looked for where it isn't, called "not sent", and sent
   * again. A new key of the SAME account is fine, and with a dead key the only
   * way for the check to end. A draft no page shows any more doesn't count: it
   * can't be let go by hand, and `settle` leaves it to its own account.
   */
  private underWay(sourceId: string): Array<{ workspace: string; user: string } | null> {
    const live = this.p.liveIntents(), rows = this.rows();
    return this.p.drafts.all()
      .filter((d) => {
        const row = d.row === null ? null : rows.find((r) => r.key === d.row);
        if ((d.attempt?.source ?? row?.source ?? d.target?.source) !== sourceId) return false;
        if (this.sending.has(d.id)) return true;
        return !!d.attempt && !d.sent && (d.row === null ? live(d.intentId) : !!row && live(row.intentId));
      })
      .map((d) => d.attempt ?? this.st(sourceId).account);
  }

  /** Another key: nothing known through the last one is shown any more. */
  private startOver(sourceId: string): void {
    this.state.delete(sourceId);
    this.said.clear(); this.names.clear(); this.lastRead.clear(); this.loaded.clear(); this.over.clear(); this.rowRest.clear(); this.rowProblem.clear(); this.backlog.clear();
    for (const k of this.onScreen) this.wanted.add(k);
  }

  async targets(): Promise<{ ok: true; targets: ConnectorTarget[] } | { ok: false; error: string }> {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    const out: ConnectorTarget[] = [];
    let error: string | null = null;
    for (const c of this.p.connectors) {
      if (!c.hasKey()) continue;
      const s = this.st(c.id);
      try { await this.account(c); out.push(...await c.targets()); this.fine(s); } catch (e) { const err = asConnectorError(e); this.fail(s, err); error = err.kind; }
    }
    return error && !out.length ? { ok: false, error } : { ok: true, targets: out };
  }

  // ── what the renderer sees ──

  private rows(): ConnectorRow[] { return connectorRows(indexRefs(this.p.refs.get())); }

  view(): ConnectorsView {
    if (!this.p.enabled()) return CONNECTORS_OFF;
    return {
      enabled: true,
      sources: this.p.connectors.map((c): ConnectorSourceView => {
        const s = this.st(c.id);
        const connected = c.hasKey();
        return {
          id: c.id, name: c.name, connected, problem: connected ? s.problem : 'not-connected', needed: s.needed, maxLength: c.maxLength,
          account: s.account?.userName ?? null, workspace: s.account?.workspaceName ?? null,
        };
      }),
      rows: this.rows().map((r) => ({
        key: r.key, source: r.source, intentId: r.intentId, chatName: this.names.get(this.chatKey(r)) ?? null, scope: r.scope,
        at: r.at, unseen: r.unseen, stopped: r.stopped, until: r.until, problem: this.rowProblem.get(r.key) ?? null,
        messages: r.messages.map((m) => {
          const t = this.said.get(m.key);
          return { key: m.key, dir: m.dir, at: m.at, link: m.link, author: t?.author ?? null, text: t && !t.deleted ? t.text : null, deleted: !!t?.deleted };
        }),
      })),
      drafts: this.draftViews(),
      sent: Object.fromEntries([...this.done].map(([id, d]) => [id, d.row])),
    };
  }
  private readonly chatKey = (r: { source: string; workspace: string; chat: string }): string => `${r.source}|${r.workspace}|${r.chat}`;

  private draftViews(): ConnectorDraftView[] {
    // Sent and only waiting for its ref to be written: not a draft any more.
    // `sending` with nobody sending: yCal quit half-way, and all that is left is to check.
    try {
      return this.p.drafts.all().filter((d) => !d.sent)
        .map((d) => draftView(d.state === 'sending' && !this.sending.has(d.id) ? { ...d, state: 'checking' } : d));
    } catch { return []; }
  }

  // ── drafts ──

  saveDraft(d: ConnectorDraftInput): Done {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    if (typeof d?.id !== 'string' || !d.id || typeof d.text !== 'string' || typeof d.intentId !== 'string') return { ok: false, error: 'invalid draft' };
    if (d.text.length > DRAFT_MAX) return { ok: false, error: `longer than ${DRAFT_MAX} characters` };
    // A late autosave must not bring a sent message back; other words are
    // another message, and saying "saved" would lose them.
    const sent = this.done.get(d.id);
    if (sent) return sent.text === d.text.trim() || !d.text.trim() ? { ok: true } : { ok: false, error: 'already sent' };
    try {
      const cur = this.p.drafts.get(d.id);
      if (this.sending.has(d.id) || (cur && (cur.sent || cur.state === 'sending' || cur.state === 'checking'))) return { ok: false, error: 'being sent' };
      const clean: StoredDraft = {
        id: d.id, intentId: d.intentId, row: d.row ?? null, target: d.target ?? null, text: d.text,
        // Still says why it wasn't sent until it is sent.
        state: cur?.state === 'not-sent' ? 'not-sent' : 'draft', problem: cur?.problem ?? null,
        ...(cur?.tried ? { tried: cur.tried } : {}),
      };
      if (!clean.text.trim() && !clean.target) this.p.drafts.delete(d.id); else this.p.drafts.put(clean);
      this.p.changed();
      return { ok: true };
    } catch (e) { return { ok: false, error: asConnectorError(e).message }; }
  }

  discardDraft(id: string): Done {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    try {
      const d = this.p.drafts.get(id);
      // `checking` can be let go (its chat may be gone for good): nothing is sent by it.
      if (d && (d.sent || this.sending.has(id))) return { ok: false, error: 'being sent' };
      this.p.drafts.delete(id);
      this.p.changed();
      return { ok: true };
    } catch (e) { return { ok: false, error: asConnectorError(e).message }; }
  }

  // ── sending ──

  /**
   * Sends the draft the user has just looked over. `reviewed` is what they were
   * shown: if the draft is not that any more, nothing goes out.
   */
  send(id: string, reviewed: { text: string; target: ConnectorTarget | null; row: string | null }): Promise<SendResult> {
    const running = this.sending.get(id);
    if (running) return running;
    const p = this.sendOnce(id, reviewed).finally(() => { this.sending.delete(id); this.p.changed(); });
    this.sending.set(id, p);
    return p;
  }

  private async sendOnce(id: string, reviewed: { text: string; target: ConnectorTarget | null; row: string | null }): Promise<SendResult> {
    const no = (error: string, d?: StoredDraft): SendResult => ({ ok: false, error, draft: d ? draftView(d) : null });
    if (!this.p.enabled()) return no('connectors are off');
    const sent = this.done.get(id);
    if (sent) return sent.text === reviewed.text.trim() ? { ok: true, row: sent.row } : no('already sent, with other words');
    const filed = this.filedAs(id);
    if (filed) return { ok: true, row: filed };
    let d: StoredDraft | undefined;
    try { d = this.p.drafts.get(id); } catch (e) { return no(asConnectorError(e).message); }
    if (!d) return no('nothing to send');
    if (d.sent || d.state === 'sending' || d.state === 'checking') return no('being sent', d);
    const text = d.text.trim();
    if (!text) return no('nothing to send', d);
    if (reviewed.text.trim() !== text || (reviewed.row ?? null) !== d.row || (d.row === null && (reviewed.target?.id !== d.target?.id || reviewed.target?.source !== d.target?.source))) {
      return no('changed since you looked it over', d);
    }
    const row = d.row === null ? null : this.rows().find((r) => r.key === d!.row) ?? null;
    if (d.row !== null && !row) return no('this conversation is no longer here', d);
    if (!row && (!d.target || !this.p.intentExists(d.intentId))) return no(d.target ? 'this intent no longer exists' : 'nobody to send to', d);

    let c: Connector;
    let s: SourceState | null = null;
    let attempt: NonNullable<StoredDraft['attempt']>;
    try {
      c = this.source(row ? row.source : d.target!.source);
      if (text.length > c.maxLength) return no(`longer than ${c.maxLength} characters`, d);
      s = this.st(c.id);
      const acc = await this.account(c);
      if (row && acc.workspace !== row.workspace) throw new ConnectorError('rejected', 'another workspace is connected on this Mac');
      if (d.tried) { const r = await this.lookAgain(d); if (r) return r; }
      const chat = row ? { chat: row.chat, scope: row.scope } : await c.open(d.target!);
      if (!row) this.names.set(this.chatKey({ source: c.id, workspace: acc.workspace, chat: chat.chat }), d.target!.name);
      const thread = row && row.scope === 'thread' ? row.messages.find((m) => m.key === row.key)!.id : null;
      // By the source's clock, so that looking for it later starts where it can be.
      const t = c.clock();
      attempt = { source: c.id, workspace: acc.workspace, user: acc.user, chat, thread, since: Math.min(t.now - t.within, d.tried && sameAsTried(d) ? d.tried.since : Infinity) };
    } catch (e) { return this.notSent(d, asConnectorError(e), s); }
    if (!this.p.enabled()) return no('connectors are off', d);
    // Another key meanwhile: it would go out as whoever that is, to a chat looked up as somebody else.
    if (this.st(c.id) !== s) return no('the connection was changed meanwhile', d);

    const out: StoredDraft = { ...d, text, state: 'sending', problem: null, attempt };
    // Not on disk = not sent: a quit now would leave nothing to check.
    try { this.p.drafts.put(out); } catch (e) { return no(`the draft could not be saved: ${asConnectorError(e).message}`, d); }
    this.p.changed();
    try {
      const m = await c.send(attempt.chat, text, { thread: attempt.thread });
      this.fine(s);
      return this.landed(out, m);
    } catch (e) {
      const err = asConnectorError(e);
      if (err.sent === 'no') return this.notSent(out, err, s);
      this.fail(s, err);
      const checking: StoredDraft = { ...out, state: 'checking', problem: { kind: err.kind } };
      this.keep(checking);
      return this.settle(checking);
    }
  }

  private notSent(d: StoredDraft, e: ConnectorError, s: SourceState | null): SendResult {
    if (s) this.fail(s, e);
    const next: StoredDraft = {
      ...d, state: 'not-sent', attempt: undefined,
      problem: {
        kind: e.kind, ...(e.needed.length ? { needed: e.needed } : {}), ...(e.kind === 'rejected' ? { detail: e.message } : {}),
        ...(e.retryAfterMs ? { retryAt: this.p.now() + e.retryAfterMs } : {}),
      },
    };
    this.keep(next);
    return { ok: false, error: e.kind, draft: draftView(next) };
  }

  /** A state change that must not turn into an error of its own: disk keeps `sending`, which is checked again. */
  private keep(d: StoredDraft): void {
    try { this.p.drafts.put(d); } catch (e) { console.error('[yCal connectors] draft state not saved', (e as Error).message); }
  }

  /** The source confirmed it: file the ref, then let the draft go. */
  private landed(d: StoredDraft, m: FoundMessage): SendResult {
    const a = d.attempt!;
    const { row, ops } = sentOps({ source: a.source, workspace: a.workspace, chat: a.chat.chat, scope: a.chat.scope }, m,
      d.row !== null ? { row: d.row } : { intentId: d.intentId }, d.id);
    this.done.set(d.id, { row, text: d.text.trim() });
    this.claimed.set(messageKey(a.source, a.workspace, a.chat.chat, m.id), d.id);
    this.said.set(messageKey(a.source, a.workspace, a.chat.chat, m.id), { author: null, text: d.text, deleted: false });
    this.keep({ ...d, state: 'sending', problem: null, sent: { message: m, ops } });
    this.file(d.id, ops);
    return { ok: true, row };
  }
  private file(id: string, ops: LwwOp[]): void {
    // Filed before, and only clearing the draft failed: writing it again would
    // undo what was done to the row since. But the draft goes only once the
    // ref is on disk: until then it is all that survives a quit.
    try { if (this.p.refs.commit(this.filedAs(id) ? [] : ops)) this.p.drafts.delete(id); } catch (e) { console.error('[yCal connectors] sent, not filed yet', (e as Error).message); }
  }

  /** The row this draft is already in: it was sent, and only clearing it away failed. */
  private filedAs(draft: string): string | null {
    for (const r of indexRefs(this.p.refs.get()).refs.values()) if (r.draft === draft) return r.row;
    return null;
  }

  /**
   * Before a draft that was called "not sent" goes out again: is the message
   * there after all? null = no, it can be sent. Throws when it can't tell.
   */
  private async lookAgain(d: StoredDraft): Promise<SendResult | null> {
    const a = d.tried!;
    const c = this.source(a.source);
    const s = this.st(c.id);
    if (!sameAccount(await this.account(c), a)) throw new ConnectorError('rejected', 'another account is connected on this Mac');
    const hit = await c.findSent(a.chat, a.text, { thread: a.thread, since: a.since, until: a.looked!.until, known: this.knownIn(a, d.id) });
    const no = (error: string, x: StoredDraft): SendResult => ({ ok: false, error, draft: draftView(x) });
    if (!this.p.enabled()) return no('connectors are off', d);
    if (this.st(c.id) !== s) return no('the connection was changed meanwhile', d);
    if (!hit) return null;
    const owner = this.claimed.get(messageKey(a.source, a.workspace, a.chat.chat, hit.id));
    if (owner !== undefined && owner !== d.id) return no('still checking the one before', d);
    if (sameAsTried(d)) return this.landed({ ...d, attempt: a }, hit);
    // It was changed since: what went out is one message, this is another. The
    // first is filed, and the user sees that before the second goes.
    const { ops } = sentOps({ source: a.source, workspace: a.workspace, chat: a.chat.chat, scope: a.chat.scope }, hit, d.row !== null ? { row: d.row } : { intentId: d.intentId });
    if (!this.p.refs.commit(ops)) return no('still syncing, try again in a moment', d);
    this.said.set(messageKey(a.source, a.workspace, a.chat.chat, hit.id), { author: null, text: a.text, deleted: false });
    const next: StoredDraft = { ...d, state: 'draft', problem: null, tried: undefined };
    this.keep(next);
    return no('the version before your changes did go out, it is on this page now', next);
  }

  /** Did it go out? Looks at the source; never sends. */
  private async settle(d: StoredDraft): Promise<SendResult> {
    const a = d.attempt!;
    const checking = (): SendResult => ({ ok: false, error: 'checking', draft: draftView(d) });
    const filed = this.filedAs(d.id);
    if (filed) {
      this.done.set(d.id, { row: filed, text: d.text.trim() });
      try { if (this.p.refs.commit([])) this.p.drafts.delete(d.id); } catch { /* next round */ }
      return { ok: true, row: filed };
    }
    let s: SourceState | null = null;
    try {
      const c = this.source(a.source);
      s = this.st(c.id);
      const acc = await this.account(c);
      if (!sameAccount(acc, a)) return checking(); // only the right one can tell
      const t = c.clock();
      const until = a.looked?.until ?? t.now + t.within + LATE_MS;
      const hit = await c.findSent(a.chat, d.text, { thread: a.thread, since: a.since, until, known: this.knownIn(a, d.id) });
      // Switched off meanwhile: it is looked for again once it is on. Another
      // key: what that one can't see may be there all the same.
      if (!this.p.enabled() || this.st(c.id) !== s) return checking();
      if (hit) {
        // Found by another draft with the same words meanwhile: look again later.
        const owner = this.claimed.get(messageKey(a.source, a.workspace, a.chat.chat, hit.id));
        if (owner !== undefined && owner !== d.id) return checking();
        // It went out, whatever was done to the draft while we looked.
        return this.landed(d, hit);
      }
      // A request on its way can still arrive: only "not there" twice, a while apart, counts.
      if (!a.looked) {
        if (this.p.drafts.get(d.id)?.attempt) this.keep({ ...d, state: 'checking', attempt: { ...a, looked: { at: this.p.now(), until } } });
        return checking();
      }
      if (this.p.now() - a.looked.at < SETTLE_AFTER_MS) return checking();
      const gone: StoredDraft = { ...d, state: 'not-sent', attempt: undefined, tried: { ...a, text: d.text, target: d.target }, problem: { kind: 'not-found' } };
      // Let go while we looked: it stays gone.
      if (this.p.drafts.get(d.id)?.attempt) this.keep(gone);
      return { ok: false, error: 'not-found', draft: draftView(gone) };
    } catch (e) {
      if (s) this.fail(s, asConnectorError(e));
      return checking();
    }
  }
  /** Messages in this chat that are something else: filed, or another draft's. */
  private knownIn(a: NonNullable<StoredDraft['attempt']>, draft: string): Set<string> {
    const known = new Set<string>();
    for (const r of indexRefs(this.p.refs.get()).refs.values()) if (r.source === a.source && r.workspace === a.workspace && r.chat === a.chat.chat) known.add(r.id);
    for (const [key, owner] of this.claimed) if (owner !== draft) { const k = parseMessageKey(key); if (k && k.chat === a.chat.chat) known.add(k.id); }
    for (const x of this.p.drafts.all()) if (x.sent && x.id !== draft && x.attempt?.chat.chat === a.chat.chat) known.add(x.sent.message.id);
    return known;
  }

  // ── commands on what is here ──

  command(cmd: ConnectorCommand): Done {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    const r = connectorCommandOps(this.p.refs.get(), cmd);
    if (!r.ok) return r;
    if (!this.p.refs.commit(r.ops)) return { ok: false, error: 'still syncing — try again in a moment' };
    if (r.ops.length) this.p.changed();
    return { ok: true };
  }

  /** The rows on screen; [] when none. */
  focus(rows: readonly string[]): void {
    const before = this.onScreen;
    this.onScreen = new Set(rows);
    for (const k of this.wanted) if (!this.onScreen.has(k)) this.wanted.delete(k);
    if (!this.p.enabled() || !rows.length) return;
    // A row that comes on screen is read once, however old, and all of it:
    // what it says may have been edited since.
    const ix = indexRefs(this.p.refs.get());
    for (const k of rows) {
      if (before.has(k)) continue;
      const sent = ix.rows.get(k)?.sent ?? [];
      if (this.p.now() - (this.lastRead.get(k) ?? 0) > 30_000) for (const m of sent) this.loaded.delete(m.key);
      // Read a moment ago, and all of it: nothing to ask again.
      else if (sent.every((m) => m.scope === 'thread' || this.loaded.has(m.key))) continue;
      this.wanted.add(k);
    }
    void this.tick();
  }

  // ── reading replies ──

  /** One round; called on a timer. Rounds never overlap. */
  tick(): Promise<void> {
    if (!this.p.enabled()) return Promise.resolve();
    this.ticking ??= this.round().catch((e) => console.error('[yCal connectors] round failed', asConnectorError(e).message))
      .finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async round(): Promise<void> {
    let moved = false;
    for (const { id } of this.p.drafts.all()) {
      if (!this.p.enabled()) return;
      const d = this.p.drafts.get(id); // as it is now, not when the round began
      if (!d) continue;
      if (d.sent) {
        const a = d.attempt!;
        if (!this.done.has(d.id)) this.done.set(d.id, { row: d.row ?? messageKey(a.source, a.workspace, a.chat.chat, d.sent.message.id), text: d.text.trim() });
        this.file(d.id, d.sent.ops); moved = true; continue;
      }
      // `sending` with nobody sending: yCal quit half-way.
      if ((d.state === 'sending' || d.state === 'checking') && d.attempt && !this.sending.has(d.id) && this.st(d.attempt.source).until <= this.p.now()) {
        await this.settle(d); moved = true;
      }
    }
    const now = this.p.now();
    const live = this.p.liveIntents();
    const last = (r: ConnectorRow): number => this.lastRead.get(r.key) ?? 0;
    const due = this.rows().filter((r) => {
      const c = this.p.connectors.find((x) => x.id === r.source);
      if (!c?.hasKey() || this.st(r.source).until > now || (this.rowRest.get(r.key) ?? 0) > now) return false;
      // A deleted or archived intent: read only what its open page shows.
      if (!live(r.intentId) && !this.onScreen.has(r.key)) return false;
      if (this.wanted.has(r.key) || this.backlog.has(r.key)) return true;
      if (!live(r.intentId)) return false;
      const every = readEvery(r, this.onScreen.has(r.key), now);
      return every !== null && now - last(r) >= every;
    });
    const seen = due.filter((r) => this.onScreen.has(r.key))
      .sort((a, b) => Number(this.wanted.has(b.key)) - Number(this.wanted.has(a.key)) || last(a) - last(b));
    const rest = due.filter((r) => !this.onScreen.has(r.key)).sort((a, b) => last(a) - last(b) || b.at - a.at);
    for (const r of [...seen.slice(0, READS_PER_TICK - Math.min(rest.length, BACKGROUND_PER_TICK)), ...rest.slice(0, BACKGROUND_PER_TICK)]) {
      if (!this.p.enabled()) return;
      if (this.st(r.source).until > this.p.now()) continue;
      if (await this.read(r)) moved = true;
    }
    if (moved) this.p.changed();
  }

  /**
   * Which messages sent to read around. A thread is read whole. In a direct
   * chat each has its own day: those not read since it was over, and on
   * screen also those whose words aren't here — newest first, a few days at a
   * time, so a long conversation is never read from the start again. Counted
   * in days, not messages: twenty sent in one afternoon are one request.
   */
  private toRead(r: ConnectorRow, live: boolean): { sent: MessageRef[]; more: boolean } {
    const all = sentIn(r);
    if (r.scope === 'thread') return { sent: all, more: false };
    const need = all.filter((m) => (live && m.at + REPLY_WINDOW_MS > r.readTo && !this.over.has(m.key))
      || (this.onScreen.has(r.key) && !this.loaded.has(m.key))).reverse();
    let days = 0, n = 0;
    for (; n < need.length; n++) {
      days += n ? Math.min(REPLY_WINDOW_MS, need[n - 1].at - need[n].at) : REPLY_WINDOW_MS;
      if (days > DAYS_PER_READ * REPLY_WINDOW_MS) break;
    }
    return { sent: need.slice(0, n).reverse(), more: n < need.length };
  }

  private async read(r: ConnectorRow): Promise<boolean> {
    const c = this.source(r.source);
    const s = this.st(r.source);
    try {
      const acc = await this.account(c);
      if (acc.workspace !== r.workspace) { // read on a Mac connected to it
        this.lastRead.set(r.key, this.p.now()); this.wanted.delete(r.key);
        const known = this.rowProblem.get(r.key) === 'not-connected';
        this.rowProblem.set(r.key, 'not-connected');
        return !known;
      }
      const { sent, more } = this.toRead(r, this.p.liveIntents()(r.intentId));
      const began = c.clock();
      const got = sent.length ? await c.fetchReplies(watchFor(r, sent)) : [];
      const ck = this.chatKey(r);
      const name = this.names.get(ck) ?? await c.chatName(r.chat).catch(() => null);
      // Switched off, or another key, while we were asking: not ours to use.
      if (!this.p.enabled() || this.st(r.source) !== s) return false;
      this.names.set(ck, name);
      // As the intents are now: one may have been archived while we asked.
      const alive = this.p.liveIntents(), live = alive(r.intentId);
      const where = { source: r.source, workspace: r.workspace, chat: r.chat, scope: r.scope };
      // What you type in the source's own app stays there.
      const ops = replyOps(this.p.refs.get(), where, got.filter((m) => !m.mine && !m.deleted), alive);
      const filed = this.p.refs.commit(ops); // no: unreadable right now, found again next time
      const here = new Set<string>();
      for (const m of got) {
        const key = messageKey(r.source, r.workspace, r.chat, m.id);
        here.add(key);
        this.said.set(key, { author: m.author, text: m.text, deleted: m.deleted });
      }
      const read = new Set(sent.map((m) => m.key));
      const ids = new Set(got.map((m) => m.id));
      // Only what this read would have shown can be missing from it.
      const covered = (m: MessageRef): boolean => (m.dir === 'out' ? read.has(m.key)
        : r.scope === 'thread' || (m.thread !== null ? ids.has(m.thread) : sent.some((x) => m.at > x.at && m.at <= x.at + REPLY_WINDOW_MS)));
      for (const m of r.messages) if (!here.has(m.key) && covered(m)) this.said.set(m.key, { author: this.said.get(m.key)?.author ?? null, text: '', deleted: true });
      if (r.scope === 'day' && filed) {
        for (const m of sent) {
          this.loaded.add(m.key);
          if (live && began.now - began.within > m.at + REPLY_WINDOW_MS + OVER_AFTER_MS / 2) this.over.add(m.key);
        }
        // Every day of it over and read: no Mac has to again.
        if (live && r.until !== null && r.readTo < r.until && sentIn(r).every((m) => m.at + REPLY_WINDOW_MS <= r.readTo || this.over.has(m.key))) this.p.refs.commit(readOps(r.key, r.until));
      }
      this.lastRead.set(r.key, this.p.now());
      this.rowRest.delete(r.key); this.rowProblem.delete(r.key);
      // Not filed = no headway: the same again, but not every round.
      if (!filed) this.rowRest.set(r.key, this.p.now() + 30_000);
      else if (more) this.backlog.add(r.key);
      else { this.backlog.delete(r.key); this.wanted.delete(r.key); }
      this.fine(s);
      return true;
    } catch (e) {
      const err = asConnectorError(e);
      this.fail(s, err);
      if (this.st(r.source) !== s) return false; // what the old key ran into
      // About this chat alone: it rests, the others go on. Otherwise the source
      // rests, and the row is still wanted when it is back.
      if (err.kind === 'rejected' || err.kind === 'error' || err.kind === 'scope') {
        this.rowRest.set(r.key, this.p.now() + ROW_REST_MS);
        this.rowProblem.set(r.key, err.kind);
      }
      return true;
    }
  }
}

const sameAccount = (a: { workspace: string; user: string }, b: { workspace: string; user: string }): boolean => a.workspace === b.workspace && a.user === b.user;

const sameAsTried = (d: StoredDraft): boolean => d.text.trim() === d.tried!.text
  && (d.row !== null || (d.target?.id === d.tried!.target?.id && d.target?.source === d.tried!.target?.source));

function draftView(d: StoredDraft): ConnectorDraftView {
  return { id: d.id, intentId: d.intentId, row: d.row, target: d.target, text: d.text, state: d.state, problem: d.problem };
}
