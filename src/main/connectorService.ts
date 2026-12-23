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
  CONNECTORS_OFF, MESSAGE_MAX, connectorCommandOps, connectorRows, indexRefs, messageKey, readEvery, replyOps, sentOps, watchFor,
  type ConnectorCommand, type ConnectorDraftInput, type ConnectorDraftView, type ConnectorProblem, type ConnectorRow,
  type ConnectorSourceView, type ConnectorTarget, type ConnectorsView, type FoundMessage,
} from '@shared/connectors';
import type { LwwFile, LwwOp } from '@shared/intents';
import type { ConnectorDrafts, StoredDraft } from './connectorDrafts';
import { asConnectorError, ConnectorError, type Connector, type ConnectorAccount } from './connectors/types';

export interface ServicePorts {
  enabled(): boolean;
  connectors: readonly Connector[];
  drafts: ConnectorDrafts;
  refs: { get(): LwwFile; commit(ops: readonly LwwOp[]): boolean };
  intentExists(id: string): boolean;
  now(): number;
  changed(): void;
}

export type SendResult = { ok: true; row: string } | { ok: false; draft: ConnectorDraftView | null; error: string };
type Done = { ok: true } | { ok: false; error: string };

/** Look for a message whose answer never came for this long before saying it isn't there. */
export const SETTLE_AFTER_MS = 60_000;
/** The Mac's clock may run ahead of the source's by this much. */
const CLOCK_SKEW_MS = 2 * 60_000;
/** Reads per tick, so a long list of rows can't use up the source's limit. */
const READS_PER_TICK = 8;

interface SourceState { account: ConnectorAccount | null; checkedAt: number; problem: ConnectorProblem | null; needed: string[]; until: number }

export class ConnectorService {
  private readonly said = new Map<string, { author: string | null; text: string; deleted: boolean }>();
  private readonly names = new Map<string, string | null>();
  private readonly lastRead = new Map<string, number>();
  private readonly state = new Map<string, SourceState>();
  private readonly sending = new Map<string, Promise<SendResult>>();
  /** Sent in this run: a late second press answers with the same row. */
  private readonly done = new Map<string, string>();
  /** Rows on screen, by key. */
  private onScreen: ReadonlySet<string> = new Set();
  /** Rows to read as soon as possible: their page was just opened. */
  private readonly wanted = new Set<string>();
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
  private fail(c: Connector, e: ConnectorError): void {
    const s = this.st(c.id);
    if (e.kind === 'rejected') return; // about one chat, not the connection
    s.problem = e.kind;
    s.needed = e.needed;
    // Let a failing source rest; a refused key waits for a new one (connect).
    s.until = e.kind === 'auth' || e.kind === 'not-connected' ? Infinity : this.p.now() + (e.kind === 'rate' ? Math.max(e.retryAfterMs, 1000) : 60_000);
    if (e.kind === 'auth') s.account = null;
  }
  /** Who the key belongs to: asked once, or again each minute while a permission is missing. Throws with the reason. */
  private async account(c: Connector): Promise<ConnectorAccount> {
    const s = this.st(c.id);
    if (!c.hasKey()) throw new ConnectorError('not-connected', 'not connected on this Mac');
    if (s.account && (!s.account.missing.length || this.p.now() - s.checkedAt < 60_000)) return s.account;
    try {
      s.account = await c.check();
      s.checkedAt = this.p.now();
      s.problem = s.account.missing.length ? 'scope' : null;
      s.needed = s.account.missing;
      return s.account;
    } catch (e) { const err = asConnectorError(e); this.fail(c, err); throw err; }
  }

  async connect(sourceId: string, key: string): Promise<Done> {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    try {
      const c = this.source(sourceId);
      c.setKey(key.trim() || null);
      this.state.delete(sourceId);
      try { await this.account(c); } catch (e) {
        const err = asConnectorError(e);
        // A key the source refuses is not kept; one that couldn't be checked is.
        if (err.kind === 'auth') { c.setKey(null); this.state.delete(sourceId); }
        this.p.changed();
        return { ok: false, error: err.kind === 'auth' ? 'refused' : err.kind };
      }
      this.said.clear(); this.names.clear(); this.lastRead.clear();
      this.p.changed();
      return { ok: true };
    } catch (e) { return { ok: false, error: asConnectorError(e).message }; }
  }

  disconnect(sourceId: string): Done {
    try {
      this.source(sourceId).setKey(null);
      this.state.delete(sourceId);
      this.said.clear(); this.names.clear(); this.lastRead.clear();
      this.p.changed();
      return { ok: true };
    } catch (e) { return { ok: false, error: asConnectorError(e).message }; }
  }

  async targets(): Promise<{ ok: true; targets: ConnectorTarget[] } | { ok: false; error: string }> {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    const out: ConnectorTarget[] = [];
    let error: string | null = null;
    for (const c of this.p.connectors) {
      if (!c.hasKey()) continue;
      try { await this.account(c); out.push(...await c.targets()); } catch (e) { const err = asConnectorError(e); this.fail(c, err); error = err.kind; }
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
          id: c.id, name: c.name, connected, problem: connected ? s.problem : 'not-connected', needed: s.needed,
          account: s.account?.userName ?? null, workspace: s.account?.workspaceName ?? null,
        };
      }),
      rows: this.rows().map((r) => ({
        key: r.key, source: r.source, intentId: r.intentId, chatName: this.names.get(this.chatKey(r)) ?? null, scope: r.scope,
        at: r.at, unseen: r.unseen, stopped: r.stopped, until: r.until,
        messages: r.messages.map((m) => {
          const t = this.said.get(m.key);
          return { key: m.key, dir: m.dir, at: m.at, link: m.link, author: t?.author ?? null, text: t && !t.deleted ? t.text : null, deleted: !!t?.deleted };
        }),
      })),
      drafts: this.draftViews(),
    };
  }
  private readonly chatKey = (r: { source: string; workspace: string; chat: string }): string => `${r.source}|${r.workspace}|${r.chat}`;

  private draftViews(): ConnectorDraftView[] {
    // Sent and only waiting for its ref to be written: not a draft any more.
    try { return this.p.drafts.all().filter((d) => !d.sent).map(draftView); } catch { return []; }
  }

  // ── drafts ──

  saveDraft(d: ConnectorDraftInput): Done {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    if (typeof d?.id !== 'string' || !d.id || typeof d.text !== 'string' || typeof d.intentId !== 'string') return { ok: false, error: 'invalid draft' };
    if (this.done.has(d.id)) return { ok: true }; // a late autosave must not bring a sent message back
    try {
      const cur = this.p.drafts.get(d.id);
      if (cur && (cur.sent || cur.state === 'sending' || cur.state === 'checking')) return { ok: false, error: 'being sent' };
      const clean: StoredDraft = {
        id: d.id, intentId: d.intentId, row: d.row ?? null, target: d.target ?? null, text: d.text.slice(0, MESSAGE_MAX * 2),
        // Still says why it wasn't sent until it is sent.
        state: cur?.state === 'not-sent' ? 'not-sent' : 'draft', problem: cur?.problem ?? null,
      };
      if (!clean.text.trim() && !clean.target) this.p.drafts.delete(d.id); else this.p.drafts.put(clean);
      return { ok: true };
    } catch (e) { return { ok: false, error: asConnectorError(e).message }; }
  }

  discardDraft(id: string): Done {
    if (!this.p.enabled()) return { ok: false, error: 'connectors are off' };
    try {
      const d = this.p.drafts.get(id);
      // `checking` can be let go (its chat may be gone for good): nothing is sent by it.
      if (d && (d.sent || d.state === 'sending' || this.sending.has(id))) return { ok: false, error: 'being sent' };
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
    const already = this.done.get(id) ?? this.filedAs(id);
    if (already) return { ok: true, row: already };
    let d: StoredDraft | undefined;
    try { d = this.p.drafts.get(id); } catch (e) { return no(asConnectorError(e).message); }
    if (!d) return no('nothing to send');
    if (d.sent || d.state === 'sending' || d.state === 'checking') return no('being sent', d);
    const text = d.text.trim();
    if (!text) return no('nothing to send', d);
    if (text.length > MESSAGE_MAX) return no(`longer than ${MESSAGE_MAX} characters`, d);
    if (reviewed.text.trim() !== text || (reviewed.row ?? null) !== d.row || (d.row === null && (reviewed.target?.id !== d.target?.id || reviewed.target?.source !== d.target?.source))) {
      return no('changed since you looked it over', d);
    }
    const row = d.row === null ? null : this.rows().find((r) => r.key === d!.row) ?? null;
    if (d.row !== null && !row) return no('this conversation is no longer here', d);
    if (!row && (!d.target || !this.p.intentExists(d.intentId))) return no(d.target ? 'this intent no longer exists' : 'nobody to send to', d);

    let c: Connector;
    let attempt: NonNullable<StoredDraft['attempt']>;
    try {
      c = this.source(row ? row.source : d.target!.source);
      const acc = await this.account(c);
      if (row && acc.workspace !== row.workspace) throw new ConnectorError('rejected', 'another workspace is connected on this Mac');
      const chat = row ? { chat: row.chat, scope: row.scope } : await c.open(d.target!);
      if (!row) this.names.set(this.chatKey({ source: c.id, workspace: acc.workspace, chat: chat.chat }), d.target!.name);
      const thread = row && row.scope === 'thread' ? row.messages.find((m) => m.key === row.key)!.id : null;
      attempt = { source: c.id, workspace: acc.workspace, chat, thread, since: this.p.now() };
    } catch (e) { return this.notSent(d, asConnectorError(e)); }

    const out: StoredDraft = { ...d, text, state: 'sending', problem: null, attempt };
    // Not on disk = not sent: a quit now would leave nothing to check.
    try { this.p.drafts.put(out); } catch (e) { return no(`the draft could not be saved: ${asConnectorError(e).message}`, d); }
    this.p.changed();
    try {
      return this.landed(out, await c.send(attempt.chat, text, { thread: attempt.thread }));
    } catch (e) {
      const err = asConnectorError(e);
      if (err.sent === 'no') return this.notSent(out, err);
      this.fail(c, err);
      const checking: StoredDraft = { ...out, state: 'checking', problem: { kind: err.kind } };
      this.keep(checking);
      return this.settle(checking);
    }
  }

  private notSent(d: StoredDraft, e: ConnectorError): SendResult {
    const c = this.p.connectors.find((x) => x.id === (d.attempt?.source ?? d.target?.source));
    if (c) this.fail(c, e);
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
    this.done.set(d.id, row);
    this.said.set(messageKey(a.source, a.workspace, a.chat.chat, m.id), { author: null, text: d.text, deleted: false });
    this.keep({ ...d, state: 'sending', problem: null, sent: { message: m, ops } });
    this.file(d.id, ops);
    return { ok: true, row };
  }
  private file(id: string, ops: LwwOp[]): void {
    try { if (this.p.refs.commit(ops)) this.p.drafts.delete(id); } catch (e) { console.error('[yCal connectors] sent, not filed yet', (e as Error).message); }
  }

  /** The row this draft is already in: it was sent, and only clearing it away failed. */
  private filedAs(draft: string): string | null {
    for (const r of indexRefs(this.p.refs.get()).refs.values()) if (r.draft === draft) return r.row;
    return null;
  }

  /** Did it go out? Looks at the source; never sends. */
  private async settle(d: StoredDraft): Promise<SendResult> {
    const a = d.attempt!;
    const filed = this.filedAs(d.id);
    if (filed) {
      this.done.set(d.id, filed);
      try { this.p.drafts.delete(d.id); } catch { /* next round */ }
      return { ok: true, row: filed };
    }
    try {
      const c = this.source(a.source);
      const acc = await this.account(c);
      if (acc.workspace !== a.workspace) throw new ConnectorError('rejected', 'another workspace is connected');
      const known = new Set<string>();
      for (const r of indexRefs(this.p.refs.get()).refs.values()) if (r.source === a.source && r.workspace === a.workspace && r.chat === a.chat.chat) known.add(r.id);
      const hit = await c.findSent(a.chat, d.text, { thread: a.thread, since: a.since - CLOCK_SKEW_MS, known });
      if (hit) return this.landed(d, hit);
      // A request on its way can still arrive: only "not there" after a while counts.
      if (this.p.now() - a.since >= SETTLE_AFTER_MS) {
        const gone: StoredDraft = { ...d, state: 'not-sent', attempt: undefined, problem: { kind: 'not-found' } };
        this.keep(gone);
        return { ok: false, error: 'not-found', draft: draftView(gone) };
      }
    } catch (e) {
      const c = this.p.connectors.find((x) => x.id === a.source);
      if (c) this.fail(c, asConnectorError(e));
    }
    return { ok: false, error: 'checking', draft: draftView(d) };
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
    // A row that comes on screen is read once, however old.
    for (const k of rows) if (!before.has(k) && this.p.now() - (this.lastRead.get(k) ?? 0) > 30_000) this.wanted.add(k);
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
    for (const d of this.p.drafts.all()) {
      if (d.sent) { this.done.set(d.id, this.done.get(d.id) ?? ''); this.file(d.id, d.sent.ops); moved = true; continue; }
      // `sending` with nobody sending: yCal quit half-way.
      if ((d.state === 'sending' || d.state === 'checking') && d.attempt && !this.sending.has(d.id) && this.st(d.attempt.source).until <= this.p.now()) {
        await this.settle(d); moved = true;
      }
    }
    const now = this.p.now();
    const due = this.rows().filter((r) => {
      const c = this.p.connectors.find((x) => x.id === r.source);
      if (!c?.hasKey() || this.st(r.source).until > now) return false;
      if (this.wanted.has(r.key)) return true;
      const every = readEvery(r, this.onScreen.has(r.key), now);
      return every !== null && now - (this.lastRead.get(r.key) ?? 0) >= every;
    }).sort((a, b) => Number(this.wanted.has(b.key)) - Number(this.wanted.has(a.key))
      || Number(this.onScreen.has(b.key)) - Number(this.onScreen.has(a.key))
      || (this.lastRead.get(a.key) ?? 0) - (this.lastRead.get(b.key) ?? 0));
    for (const r of due.slice(0, READS_PER_TICK)) {
      if (!this.p.enabled()) return;
      if (this.st(r.source).until > this.p.now()) continue;
      if (await this.read(r)) moved = true;
    }
    if (moved) this.p.changed();
  }

  private async read(r: ConnectorRow): Promise<boolean> {
    const c = this.source(r.source);
    const s = this.st(r.source);
    try {
      const acc = await this.account(c);
      this.lastRead.set(r.key, this.p.now());
      this.wanted.delete(r.key);
      if (acc.workspace !== r.workspace) return false; // read on a Mac connected to it
      const got = await c.fetchReplies(watchFor(r));
      const ck = this.chatKey(r);
      if (!this.names.get(ck)) this.names.set(ck, await c.chatName(r.chat).catch(() => null));
      const where = { source: r.source, workspace: r.workspace, chat: r.chat, scope: r.scope };
      // What you type in the source's own app stays there.
      const ops = replyOps(this.p.refs.get(), where, got.filter((m) => !m.mine && !m.deleted));
      this.p.refs.commit(ops); // unreadable right now: found again next time
      const here = new Set<string>();
      for (const m of got) {
        const key = messageKey(r.source, r.workspace, r.chat, m.id);
        here.add(key);
        this.said.set(key, { author: m.author, text: m.text, deleted: m.deleted });
      }
      for (const m of r.messages) if (!here.has(m.key)) this.said.set(m.key, { author: this.said.get(m.key)?.author ?? null, text: '', deleted: true });
      if (s.problem && s.problem !== 'scope') { s.problem = s.account?.missing.length ? 'scope' : null; s.until = 0; }
      return true;
    } catch (e) {
      const err = asConnectorError(e);
      this.lastRead.set(r.key, this.p.now());
      this.wanted.delete(r.key);
      this.fail(c, err);
      return true;
    }
  }
}

function draftView(d: StoredDraft): ConnectorDraftView {
  return { id: d.id, intentId: d.intentId, row: d.row, target: d.target, text: d.text, state: d.state, problem: d.problem };
}
