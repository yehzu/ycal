// Messages on the intent page: the Message box, a conversation's row, and
// Settings → Connectors. Nothing here knows a source beyond its icon and the
// words in SOURCES; what a message is comes from @shared/connectors.
//
// Nothing scrolls by itself: a row keeps its place when a reply comes in, a
// box opens where you are, and a box being typed in is never redrawn from
// outside (its text is its own once open).

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  type ConnectorDraftInput, type ConnectorMessageView, type ConnectorRowView, type ConnectorSourceView, type ConnectorTarget,
} from '@shared/connectors';
import type { IntentAlias } from '@shared/intents';
import { draftFor, messageCount, problemText, rowsOf, useConnectorsStore, useRowsOnScreen, type ConnectorsStore } from '../connectors';
import { MONTH_SHORT, formatTime, sameYMD } from '../dates';
import '../connectors.css';

const SOURCES: Record<string, { icon: ReactNode; keyLabel: string; about: string }> = {
  slack: {
    icon: <path d="M6.3 2.4 5 13.6M11 2.4 9.7 13.6M2.6 5.8h11M2.2 10.2h11" />,
    keyLabel: 'Slack user token (xoxp-…)',
    about: 'Messages are sent as you. The key is kept in this Mac’s Keychain; each Mac needs it once.',
  },
};

export function SourceIcon({ source, name }: { source: string; name: string }) {
  return (
    <svg className={`cx-src ${source}`} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" role="img" aria-label={name}>
      {SOURCES[source]?.icon ?? <circle cx="8" cy="8" r="5" />}
    </svg>
  );
}

const md = (t: number): string => { const d = new Date(t); return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`; };
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// ── writing ───────────────────────────────────────────────────────────────

/**
 * What was typed last at each place: main's own answer is a moment behind a
 * box closed and opened again. `saved` false: main could not keep it, so this
 * is the only copy. A row is one place, whichever page it is shown on.
 */
const typed = new Map<string, { draft: ConnectorDraftInput; saved: boolean }>();

/**
 * Write → look over → send. `row`: replying in a conversation; else a new
 * message. Every word is saved as it is typed (main keeps it, encrypted).
 */
export function Composer({ cx, alias, intentId, row, suggest, onClose, onSent }: {
  cx: ConnectorsStore;
  alias: IntentAlias | undefined;
  intentId: string;
  row: ConnectorRowView | null;
  /** Names of the chats already on this page: offered first. */
  suggest: readonly string[];
  onClose: () => void;
  onSent: (row: string, name: string) => void;
}) {
  const place = row?.key ?? intentId;
  const [start] = useState(() => {
    const t = typed.get(place);
    // Gone out since: only words main never got are still to be sent, as another message.
    const mine = t && t.draft.id in cx.sent ? (t.saved ? null : { ...t.draft, id: crypto.randomUUID() }) : t?.draft;
    const d = mine ?? draftFor(cx, alias, intentId, row?.key ?? null);
    return { id: d?.id ?? crypto.randomUUID(), text: d?.text ?? '', target: d?.target ?? null, unsaved: !!mine && !t!.saved };
  });
  const [id, setId] = useState(start.id);
  const [text, setText] = useState(start.text);
  const [target, setTarget] = useState<ConnectorTarget | null>(start.target);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const live = cx.drafts.find((d) => d.id === id);
  const source = cx.sourceOf(row?.source ?? target?.source ?? cx.sources[0]?.id ?? '');
  const name = row ? row.chatName ?? 'this conversation' : target?.name ?? '';
  const boxRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  // Autosave, and once more on the way out.
  const draft: ConnectorDraftInput = { id, intentId, row: row?.key ?? null, target, text };
  const latest = useRef(draft); latest.current = draft;
  const dirty = useRef(start.unsaved);
  const save = async (): Promise<boolean> => {
    if (!dirty.current) return true;
    dirty.current = false;
    const mine = { draft: latest.current, saved: false };
    typed.set(place, mine);
    const r = await window.ycal.connectorsSaveDraft(mine.draft).catch((e) => ({ ok: false as const, error: String(e?.message ?? e) }));
    if (r.ok) mine.saved = true; else { dirty.current = true; setErr(`Couldn’t save the draft: ${r.error}`); }
    return r.ok;
  };
  const saveRef = useRef(save); saveRef.current = save;
  useEffect(() => {
    if (!dirty.current) return;
    const t = setTimeout(() => void saveRef.current(), 300);
    return () => clearTimeout(t);
  }, [text, target, id]);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; void saveRef.current(); }; }, []);

  // It went out after all, found while this box was open (or sent from
  // elsewhere): the box is done. Its id is used up, so it must not go on as a
  // box to write in — unless something else was typed, which is a new message.
  const landed = cx.sent[id];
  useEffect(() => {
    if (landed === undefined || busy) return;
    if (dirty.current) { setId(crypto.randomUUID()); setReview(false); return; }
    typed.delete(place); onSent(landed, name);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landed, busy]);

  useEffect(() => {
    const t = textRef.current, box = boxRef.current, page = box?.closest('.c-page');
    if (row || target) t?.focus({ preventScroll: true });
    if (!box || !page) return;
    const b = box.getBoundingClientRect(), p = page.getBoundingClientRect();
    if (b.bottom > p.bottom || b.top < p.top) box.scrollIntoView({ block: 'nearest' });
  // Once, when the box opens.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const max = source?.maxLength ?? Infinity;
  const tooLong = text.trim().length > max;
  const ready = !!text.trim() && !tooLong && (!!row || !!target) && !!source?.connected;
  const sending = busy || live?.state === 'sending';
  const checking = !busy && live?.state === 'checking';
  const problem = live?.problem && live.state === 'not-sent'
    ? problemText(live.problem.kind, source?.name ?? '', live.problem)
    : !source?.connected ? problemText('not-connected', source?.name ?? 'a source') : null;

  const toReview = async (): Promise<void> => { if (ready && await save()) { setErr(null); setReview(true); } };
  const send = async (): Promise<void> => {
    if (busy) return;
    setBusy(true); setErr(null);
    const r = await window.ycal.connectorsSend(id, { text, target, row: row?.key ?? null }).catch((e) => ({ ok: false as const, draft: null, error: String(e?.message ?? e) }));
    if (r.ok) { dirty.current = false; typed.delete(place); }
    // Also when this box is gone (its row folded, another page): the page decides what is still open.
    if (r.ok) onSent(r.row, name);
    if (!here.current) return;
    setBusy(false);
    if (r.ok) return;
    setReview(false);
    if (!r.draft?.problem) setErr(`Not sent: ${r.error}.`);
  };
  const discard = async (): Promise<void> => {
    dirty.current = false;
    const r = await window.ycal.connectorsDiscardDraft(id);
    if (r.ok) { typed.delete(place); onClose(); } else setErr(`Couldn’t discard: ${r.error}`);
  };
  const keys = (e: KeyboardEvent): void => {
    // While an input method is choosing characters, these keys are its own.
    if (e.nativeEvent.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (review) setReview(false); else onClose(); }
    // ⌘Enter held down must not press the Send that just appeared under it.
    if (e.key === 'Enter' && e.repeat && review) { e.preventDefault(); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !review) { e.preventDefault(); e.stopPropagation(); void toReview(); }
  };

  return (
    <div className="cx-cmp" ref={boxRef} onKeyDown={keys} onClick={(e) => e.stopPropagation()} role="group" aria-label={row ? `Reply to ${name}` : 'New message'}>
      {review || sending ? (
        <>
          <div className="cx-to">
            <SourceIcon source={source?.id ?? ''} name={source?.name ?? ''} />
            <span>Goes to <b>{name}</b> on {source?.name}, as you</span>
          </div>
          <div className="cx-pv">{text.trim()}</div>
          <div className="cx-f">
            <span className="cx-sp" />
            <button className="cx-btn" disabled={sending} onClick={() => setReview(false)}>Edit</button>
            <button className="cx-btn pri" autoFocus disabled={sending} onClick={() => void send()}>{sending ? 'Sending…' : 'Send'}</button>
          </div>
        </>
      ) : checking ? (
        <>
          <div className="cx-pv">{text.trim()}</div>
          <div className="cx-f">
            <span role="status">{source?.connected ? `${source.name} didn’t answer. Checking whether this was sent…` : `This may have been sent. Connect ${source?.name ?? 'the source'} on this Mac to check.`}</span>
            <span className="cx-sp" />
            <button className="cx-btn" onClick={() => void discard()}>Discard</button>
            <button className="cx-btn" onClick={onClose}>Close</button>
          </div>
        </>
      ) : (
        <>
          {!row && <TargetPicker cx={cx} target={target} suggest={suggest} onPick={(t) => { dirty.current = true; setTarget(t); if (t) textRef.current?.focus({ preventScroll: true }); }} />}
          <textarea
            ref={textRef}
            value={text}
            placeholder={row ? `Reply to ${name}` : 'Write a message'}
            aria-label="Message"
            onChange={(e) => { dirty.current = true; setText(e.target.value); }}
            onBlur={() => void save()}
          />
          {(err || problem) && <div className="cx-err" role="alert">{err ?? problem}</div>}
          <div className="cx-f">
            <span>{tooLong ? `${text.trim().length - max} characters too long` : row ? 'Your reply stays in this conversation.' : 'Stays on this page, and so do the replies.'}</span>
            <span className="cx-sp" />
            {text.trim() && <button className="f-lnk" onClick={() => void discard()}>Discard</button>}
            <button className="cx-btn" onClick={onClose}>Close</button>
            <button className="cx-btn pri" disabled={!ready} onClick={() => void toReview()}>Review</button>
          </div>
        </>
      )}
    </div>
  );
}

/** To whom: type a few letters of a name or a channel. */
function TargetPicker({ cx, target, suggest, onPick }: {
  cx: ConnectorsStore; target: ConnectorTarget | null; suggest: readonly string[]; onPick: (t: ConnectorTarget | null) => void;
}) {
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(0);
  const [all, setAll] = useState<ConnectorTarget[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void window.ycal.connectorsTargets().then((r) => { if (!alive) return; if (r.ok) setAll(r.targets); else setErr(r.error); });
    return () => { alive = false; };
  }, []);
  const hits = useMemo(() => {
    const s = q.trim().toLowerCase().replace(/^[@#]/, '');
    const on = new Set(suggest);
    if (!s) return (all ?? []).filter((t) => on.has(t.name)).slice(0, 6);
    const at = (t: ConnectorTarget): number => {
      const n = t.name.toLowerCase().replace(/^#/, ''), d = (t.detail ?? '').toLowerCase();
      return n.startsWith(s) ? 0 : n.split(/[\s._-]+/).some((w) => w.startsWith(s)) || d.split(/\s+/).some((w) => w.startsWith(s)) ? 1 : n.includes(s) || d.includes(s) ? 2 : 9;
    };
    return (all ?? []).map((t) => ({ t, n: at(t) })).filter((x) => x.n < 9)
      .sort((a, b) => a.n - b.n || Number(on.has(b.t.name)) - Number(on.has(a.t.name)) || a.t.name.localeCompare(b.t.name)).slice(0, 8).map((x) => x.t);
  }, [q, all, suggest]);
  const nameOf = (id: string): string => cx.sourceOf(id)?.name ?? id;
  if (target) {
    return (
      <div className="cx-to">
        <span>To</span>
        <button className="cx-chip on" title="Change" onClick={() => onPick(null)}><SourceIcon source={target.source} name={nameOf(target.source)} />{target.name}<span aria-hidden="true">×</span></button>
      </div>
    );
  }
  return (
    <div className="cx-pick">
      <input
        autoFocus={!suggest.length || undefined}
        value={q}
        placeholder="To: a name or #channel"
        aria-label="To"
        onChange={(e) => { setQ(e.target.value); setCur(0); }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setCur((c) => Math.min(hits.length - 1, c + 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setCur((c) => Math.max(0, c - 1)); }
          if (e.key === 'Enter' && !e.metaKey && hits[cur]) { e.preventDefault(); onPick(hits[cur]); }
        }}
      />
      {hits.length > 0 && (
        <div className="cx-hits" role="listbox">
          {hits.map((t, n) => (
            <button key={`${t.source}|${t.id}`} role="option" aria-selected={n === cur} className={n === cur ? 'cur' : ''} onMouseEnter={() => setCur(n)} onClick={() => onPick(t)}>
              <SourceIcon source={t.source} name={nameOf(t.source)} />{t.name}{t.detail && <em>{t.detail}</em>}
            </button>
          ))}
        </div>
      )}
      {q.trim() && all && hits.length === 0 && <div className="cx-err">Nobody by that name, and no channel you’re in.</div>}
      {err && <div className="cx-err" role="alert">{problemText(err as never, cx.sources[0]?.name ?? '')}</div>}
    </div>
  );
}

// ── a conversation ────────────────────────────────────────────────────────

/** Why a message's words aren't here. */
function noText(m: ConnectorMessageView, s: ConnectorSourceView | undefined, row: ConnectorRowView): string {
  const name = s?.name ?? 'the source';
  if (m.deleted) return `Deleted in ${name}`;
  if (!s?.connected) return `Connect ${name} on this Mac to read`;
  if (s.problem === 'offline') return `Can’t reach ${name} right now`;
  if (s.problem === 'auth') return `${name} signed you out on this Mac`;
  if (s.problem === 'scope') return `${name} needs one more permission to show this`;
  if (row.problem === 'rejected') return `${name} doesn’t show this chat to you any more`;
  if (row.problem === 'not-connected') return `In another ${name} workspace than the one connected here`;
  if (row.problem) return `${name} didn’t answer as expected`;
  return `Loading from ${name}…`;
}

export function MessageRow({ cx, alias, row, open, onToggle, replying, onReply, onCloseReply, onSent, intentId, fresh }: {
  cx: ConnectorsStore;
  alias: IntentAlias | undefined;
  row: ConnectorRowView;
  open: boolean;
  onToggle: () => void;
  replying: boolean;
  onReply: () => void;
  onCloseReply: () => void;
  onSent: (row: string, name: string) => void;
  intentId: string;
  fresh: boolean;
}) {
  const s = cx.sourceOf(row.source);
  const name = s?.name ?? row.source;
  // Seen once it is open — also a reply that comes in while it is.
  const { run } = cx;
  useEffect(() => { if (open && row.unseen > 0) run({ type: 'seen', row: row.key }); }, [open, row.unseen, row.key, run]);
  const who = (m: ConnectorMessageView): string => (m.dir === 'out' ? 'You' : m.author ?? row.chatName ?? 'Reply');
  const first = row.messages[0], last = row.messages.at(-1)!;
  const line = (m: ConnectorMessageView): ReactNode => (m.text === null ? <span className="cx-no">{noText(m, s, row)}</span> : <>{who(m)}: {m.text}</>);
  // Every message of a row this Mac can't read says the same: once is enough.
  const blind = row.messages.every((m) => m.text === null && !m.deleted);
  const until = row.until;
  const now = Date.now();
  const draft = draftFor(cx, alias, intentId, row.key);
  const rule = row.stopped ? 'Not taking in replies. Sending again turns it back on.'
    : row.scope === 'thread' ? 'Taking in replies in this thread.'
      : until !== null && until > now ? `Taking in what ${row.chatName ?? 'they'} ${row.chatName ? 'says' : 'say'} until ${sameYMD(new Date(until), new Date(now)) ? '' : `${md(until)}, `}${formatTime(new Date(until))}.` : null;
  return (
    <div
      className={'c-ev cx-row' + (fresh ? ' new' : '')}
      data-row={row.key}
      onClick={() => { if (!String(window.getSelection() ?? '')) onToggle(); }}
    >
      <div className="c-d">{md(row.at)}<span>{formatTime(new Date(row.at))}</span></div>
      <div className="c-b">
        <div className="c-t">
          <SourceIcon source={row.source} name={name} />
          <button className="c-tt cx-tt" aria-expanded={open} onClick={(e) => { e.stopPropagation(); onToggle(); }}>{row.chatName ?? `${name} conversation`}</button>
          {row.messages.length > 1 && <span className="cx-cnt">{plural(row.messages.length, 'message')}</span>}
          {row.unseen > 0 && !open && <span className="cx-pill nw">{row.unseen} new</span>}
          {draft && !replying && <span className="cx-pill">{draft.state === 'checking' || draft.state === 'sending' ? 'Checking' : draft.state === 'not-sent' ? 'Not sent' : 'Draft'}</span>}
        </div>
        {!open ? (
          blind ? <p>{line(first)}</p> : <><p className="cx-1">{line(first)}</p>{last !== first && <p className="cx-1 cx-last">{line(last)}</p>}</>
        ) : (
          <div className="cx-body" onClick={(e) => e.stopPropagation()}>
            {blind && <p className="cx-no">{noText(first, s, row)}</p>}
            <ul className="cx-lines">
              {row.messages.map((m) => (
                <li key={m.key}>
                  <div>
                    <b>{who(m)}</b>
                    <time>{sameYMD(new Date(m.at), new Date(row.at)) ? '' : `${md(m.at)}, `}{formatTime(new Date(m.at))}</time>
                    {m.link && <a href={m.link} target="_blank" rel="noreferrer" title={`Open this message in ${name}`}>Open</a>}
                    {!blind && <div className={m.text === null ? 'cx-no' : 'cx-say'}>{m.text ?? noText(m, s, row)}</div>}
                  </div>
                  {m.dir === 'in' && (
                    <button className="cx-x" title="Remove from this page" aria-label={`Remove this message from ${who(m)} from this page`} onClick={() => cx.run({ type: 'remove', message: m.key })}>×</button>
                  )}
                </li>
              ))}
            </ul>
            {rule && <div className="cx-rule">{rule}{!row.stopped && <> <button className="f-lnk" onClick={() => cx.run({ type: 'stop', row: row.key })}>Stop</button></>}</div>}
            <div className="cx-act">
              <button className="cx-btn sm" disabled={!s?.connected} title={s?.connected ? undefined : problemText('not-connected', name)} onClick={onReply}>Reply</button>
              {last.link && <a className="cx-btn sm" href={last.link} target="_blank" rel="noreferrer">Open in {name}</a>}
              <button className="f-lnk" onClick={() => cx.run({ type: 'unfile', row: row.key })}>Remove from intent</button>
            </div>
            {replying && <Composer cx={cx} alias={alias} intentId={intentId} row={row} suggest={[]} onClose={onCloseReply} onSent={onSent} />}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Settings → Connectors ─────────────────────────────────────────────────

export function ConnectorsSettings({ cx }: { cx: ConnectorsStore }) {
  return (
    <div className="pref-section">
      <h3 className="pref-h">Connectors</h3>
      <p className="pref-row-hint" style={{ marginTop: 0, maxWidth: '62ch' }}>
        Send a message from an intent’s page; the replies come back to the same row. Only which messages
        they are syncs to your other Macs, never what they say.
      </p>
      {cx.sources.map((s) => <SourcePrefs key={s.id} s={s} />)}
    </div>
  );
}

/** Why the account can't change right now (ConnectorService.underWay). */
const PENDING: Record<string, (name: string) => string> = {
  pending: (name) => `A message is still being sent or checked. Until that is done, only a new key of the same ${name} account can be connected. Wait a minute, or discard that message on its page.`,
  'pending-unchecked': (name) => `Not saved: ${name} can’t be reached to check whose key this is, and a message is still being checked. Try again once you’re online.`,
};

function SourcePrefs({ s }: { s: ConnectorSourceView }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const about = SOURCES[s.id];
  const connect = async (): Promise<void> => {
    if (!key.trim() || busy) return;
    setBusy(true); setErr(null);
    const r = await window.ycal.connectorsConnect(s.id, key);
    setBusy(false); setKey('');
    if (!r.ok) setErr(PENDING[r.error] ? PENDING[r.error](s.name) : r.error === 'refused' ? `${s.name} refused this key.` : r.error === 'offline' ? `Saved, but ${s.name} can’t be reached to check it.` : `Couldn’t check the key (${r.error}).`);
  };
  const disconnect = async (): Promise<void> => {
    const r = await window.ycal.connectorsDisconnect(s.id);
    setErr(r.ok ? null : PENDING[r.error] ? PENDING[r.error](s.name) : `Couldn’t disconnect: ${r.error}`);
  };
  const state = !s.connected ? 'Not connected' : s.problem === 'scope' ? 'Missing a permission' : s.problem === 'auth' ? 'Signed out' : s.problem === 'offline' ? `Can’t reach ${s.name}` : s.problem === 'rate' ? 'Waiting' : s.problem ? 'Not answering' : 'Connected';
  return (
    <div className="cx-pref">
      <div className="cx-pref-h"><SourceIcon source={s.id} name={s.name} />{s.name}<span className={'cx-st' + (s.connected && !s.problem ? ' ok' : '')}><i />{state}</span></div>
      <p>{s.account ? `Signed in as ${s.account}${s.workspace ? `, in ${s.workspace}` : ''}. ` : ''}{about?.about}</p>
      {s.connected && s.problem && (s.problem === 'scope' || s.problem === 'auth') && <p className="cx-err" role="alert">{problemText(s.problem, s.name, { needed: s.needed })}</p>}
      {(!s.connected || s.problem === 'auth') && (
        <form className="cx-key" onSubmit={(e) => { e.preventDefault(); void connect(); }}>
          <input type="password" autoComplete="off" spellCheck={false} value={key} placeholder={about?.keyLabel ?? 'Key'} aria-label={about?.keyLabel ?? 'Key'} onChange={(e) => setKey(e.target.value)} />
          <button className="pref-btn" type="submit" disabled={busy || !key.trim()}>{busy ? 'Checking…' : 'Connect'}</button>
        </form>
      )}
      {err && <p className="cx-err" role="alert">{err}</p>}
      {s.connected && <button className="pref-btn" onClick={() => void disconnect()}>Disconnect this Mac</button>}
    </div>
  );
}

// ── the intent page's part ────────────────────────────────────────────────

type Filter = 'all' | 'meetings' | string;

/**
 * Everything messages add to an intent page, or null with the setting off —
 * the page then renders exactly what it did before.
 */
export function useIntentMessages(p: { alias: IntentAlias | undefined; intentId: string; scope: ReadonlySet<string>; since: number }) {
  const cx = useConnectorsStore();
  const rows = useMemo(() => rowsOf(cx, p.scope, p.alias, p.since), [cx, p.scope, p.alias, p.since]);
  useRowsOnScreen(rows, !!cx);
  const [writing, setWriting] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [replying, setReplying] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [fresh, setFresh] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const shown = useRef(p.intentId); shown.current = p.intentId;
  useEffect(() => { setWriting(false); setOpen(new Set()); setReplying(null); setFilter('all'); setFresh(null); }, [p.intentId]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 3200); return () => clearTimeout(t); }, [toast]);
  const names = useMemo(() => [...new Set(rows.map((r) => r.chatName).filter(Boolean) as string[])], [rows]);
  if (!cx) return null;

  const draft = draftFor(cx, p.alias, p.intentId, null);
  const sources = cx.sources.filter((s) => rows.some((r) => r.source === s.id) || s.connected);
  const unseen = rows.reduce((n, r) => n + r.unseen, 0);
  const toggle = (key: string): void => setOpen((o) => { const n = new Set(o); if (!n.delete(key)) n.add(key); return n; });
  const showNew = (): void => {
    const keys = rows.filter((r) => r.unseen > 0).map((r) => r.key);
    setFilter('all'); setOpen((o) => new Set([...o, ...keys]));
    // Only when none of them is in sight does the page move.
    requestAnimationFrame(() => {
      const els = keys.map((k) => document.querySelector(`[data-row="${CSS.escape(k)}"]`)).filter(Boolean) as Element[];
      const page = els[0]?.closest('.c-page')?.getBoundingClientRect();
      if (page && !els.some((e) => { const y = e.getBoundingClientRect().top; return y >= page.top && y <= page.bottom - 60; })) els[0].scrollIntoView({ block: 'center' });
    });
  };
  const chats = new Map<string, { source: string; name: string; n: number }>();
  for (const r of rows) {
    const name = r.chatName ?? `${cx.sourceOf(r.source)?.name ?? r.source} conversation`;
    const c = chats.get(`${r.source}|${name}`);
    if (c) c.n += r.messages.length; else chats.set(`${r.source}|${name}`, { source: r.source, name, n: r.messages.length });
  }
  return {
    any: rows.length > 0,
    count: messageCount(rows),
    button: (
      <button className="cx-btn cx-top" aria-expanded={writing} onClick={() => setWriting((w) => !w)}>
        Message{draft && !writing && <span className="cx-pill">{draft.state === 'draft' ? 'Draft' : draft.state === 'not-sent' ? 'Not sent' : 'Checking'}</span>}
      </button>
    ),
    composer: (
      <>
        {writing && (
          <div className="cx-flo">
            <Composer
              key={p.intentId} cx={cx} alias={p.alias} intentId={p.intentId} row={null} suggest={names} onClose={() => setWriting(false)}
              onSent={(row, name) => { setToast(`Sent to ${name}`); if (shown.current === p.intentId) { setWriting(false); setFresh(row); } }}
            />
          </div>
        )}
        {(toast || cx.error) && <div className="cx-toast" role="status">{toast ?? `Couldn’t do that: ${cx.error}`}</div>}
      </>
    ),
    header: (
      <div className="cx-tlh">
        <h4>Timeline</h4>
        {unseen > 0 && <button className="cx-new" onClick={showNew}>{plural(unseen, 'new reply', 'new replies')}</button>}
        <div className="cx-flt" role="group" aria-label="Show">
          {[['all', 'All'], ['meetings', 'Meetings'], ...sources.map((s) => [s.id, s.name])].map(([k, l]) => (
            <button key={k} className={filter === k ? 'on' : ''} aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
      </div>
    ),
    /** The page's own rows with the conversations among them, newest first. */
    timeline: (meetings: ReadonlyArray<{ at: number; el: ReactNode }>): ReactNode[] => [
      ...(filter === 'all' || filter === 'meetings' ? meetings : []),
      ...rows.filter((r) => filter === 'all' || filter === r.source).map((r) => ({
        at: r.at,
        el: (
          <MessageRow
            key={r.key} cx={cx} alias={p.alias} row={r} intentId={p.intentId} fresh={fresh === r.key}
            open={open.has(r.key)} onToggle={() => toggle(r.key)}
            replying={replying === r.key} onReply={() => setReplying(r.key)} onCloseReply={() => setReplying((k) => (k === r.key ? null : k))}
            onSent={(_row, name) => { setReplying((k) => (k === r.key ? null : k)); setToast(`Sent to ${name}`); }}
          />
        ),
      })),
    ].sort((a, b) => b.at - a.at).map((x) => x.el),
    chats: chats.size > 0 && (
      <>
        <h4>Chats</h4>
        <ul className="cx-chats">
          {[...chats].map(([k, c]) => <li key={k}><SourceIcon source={c.source} name={cx.sourceOf(c.source)?.name ?? c.source} /><span>{c.name}</span><em>{c.n}</em></li>)}
        </ul>
      </>
    ),
  };
}
