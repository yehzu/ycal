// yCal — Slack connector: sends as the user, with the user's own token.
//
// Electron-free: the key store and fetch come in as ports, so the suite runs
// this file against a fake Slack. Neither the token nor a message's text is
// ever put in an error or a log line.
//
// Reading: a channel row is one thread (conversations.replies); a direct chat
// is its history for a day after each message sent, plus the threads under
// those messages (conversations.history does not return thread replies).

import { REPLY_WINDOW_MS, type ConnectorTarget, type FoundMessage, type ReplyWatch } from '@shared/connectors';
import { ConnectorError, type Connector, type ConnectorAccount, type ConnectorChat, type ReadMessage } from './types';

export interface SlackPorts {
  key: { get(): string | null; set(key: string | null): void };
  fetch: typeof fetch;
  now?: () => number;
}

/** What each part needs. Checked against what Slack says the token has. */
export const SLACK_SCOPES = [
  'chat:write', 'im:write', 'channels:read', 'groups:read', 'im:read',
  'channels:history', 'groups:history', 'im:history', 'users:read',
];

const API = 'https://slack.com/api/';
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 10;
/** Slack splits a longer text into several messages. */
const MAX_TEXT = 4000;
const LIST_TTL_MS = 60 * 60_000;
/** Unchanged threads of a direct chat read again each time, for edits. */
const THREADS_AGAIN = 5;

interface SlackMessage {
  ts: string; thread_ts?: string; user?: string; bot_id?: string; username?: string;
  text?: string; subtype?: string; reply_count?: number; latest_reply?: string; files?: Array<{ name?: string; title?: string }>;
  bot_profile?: { name?: string };
}
interface SlackUser { id: string; name?: string; deleted?: boolean; is_bot?: boolean; real_name?: string; profile?: { display_name?: string; real_name?: string; title?: string } }
interface Me { user: string; url: string }
interface SlackChannel { id: string; name?: string; user?: string; is_im?: boolean }
type Answer = Record<string, unknown> & { ok?: boolean; error?: string; needed?: string; response_metadata?: { next_cursor?: string } };

// Real messages. Joins, topic changes and the like are not replies.
const SAID = new Set(['', 'file_share', 'thread_broadcast', 'me_message', 'bot_message', 'tombstone']);
// The request never left: no address, or no connection. The same code on a
// connection already open (Wi-Fi gone while waiting) proves nothing.
const NO_ADDRESS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
interface NetError { code?: string; syscall?: string; cause?: NetError; errors?: NetError[] }
function neverLeft(e: NetError | undefined): boolean {
  if (!e) return false;
  if (e.errors?.length) return e.errors.every(neverLeft); // one per address tried
  return NO_ADDRESS.has(e.code ?? '') || e.syscall === 'connect' || neverLeft(e.cause);
}
const AUTH = new Set(['invalid_auth', 'not_authed', 'token_expired', 'token_revoked', 'account_inactive', 'org_login_required', 'two_factor_setup_required']);
// Slack failed half-way: a send may still have gone out.
const UNSURE = new Set(['internal_error', 'fatal_error', 'request_timeout', 'service_unavailable', 'team_added_to_org']);

export const slackTime = (ts: string): number => Number(ts) * 1000;
const slackTs = (ms: number): string => (ms / 1000).toFixed(6);

const unescape = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
export const slackEscape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const EMOJI = /(?:[0-9#*]\ufe0f?\u20e3|[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f\u{e0020}-\u{e007f}]|\s)+/gu;
/**
 * Is `back` this text as Slack hands it back? Slack turns 😀 into
 * `:grinning:`, so each run of emoji and spaces in OUR text stands for any
 * run of emoji, names and spaces; everything else has to be the same.
 */
export function sameAsSent(text: string, back: string): boolean {
  const any = "(?::[a-z0-9_+'-]+:|[0-9#*]\\ufe0f?\\u20e3|[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\p{Regional_Indicator}\\u200d\\ufe0f\\u{e0020}-\\u{e007f}]|\\s)";
  const words = text.normalize('NFC').split(EMOJI).map((w) => w.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&'));
  return new RegExp(`^${any}*?${words.filter(Boolean).join(`${any}+`)}${any}*$`, 'u').test(back.normalize('NFC'));
}

/** Slack's markup → the words a person sees. */
export function slackText(raw: string, nameOf: (id: string) => string | null): string {
  return unescape(raw.replace(/<([^<>]*)>/g, (_all, body: string) => {
    const bar = body.indexOf('|');
    const target = bar < 0 ? body : body.slice(0, bar);
    const label = bar < 0 ? '' : body.slice(bar + 1);
    if (target.startsWith('@')) return `@${label || nameOf(target.slice(1)) || 'someone'}`;
    if (target.startsWith('#')) return `#${label || 'channel'}`;
    if (target.startsWith('!')) {
      if (label) return label.startsWith('@') || target.startsWith('!date') ? label : `@${label}`;
      return `@${target.slice(1).split('^')[0]}`;
    }
    return label || target.replace(/^mailto:|^tel:/, '');
  }));
}

export function createSlackConnector(ports: SlackPorts): Connector {
  const now = ports.now ?? Date.now;
  /**
   * All that is known through one key. Another key starts a new one, and a
   * late answer to the old key is written to the old one: whoever asks takes
   * `cur` once, before the first wait.
   */
  const fresh = () => ({
    me: null as Me | null,
    users: null as { at: number; list: SlackUser[] } | null,
    /** Everybody whose name was needed so far. */
    people: new Map<string, SlackUser>(),
    channels: null as { at: number; list: SlackChannel[] } | null,
    chatNames: new Map<string, string>(),
    /** Slack's limits are per method: until when each one is not to be asked. */
    rest: new Map<string, number>(),
    /**
     * Threads in direct chats, by chat and first message, as last read. A chat
     * can hold dozens, each a request of its own: only those that changed are
     * read again, and what was read before Slack asked to wait is not lost.
     */
    threads: new Map<string, { sig: string; at: number; list: SlackMessage[] }>(),
  });
  let cur = fresh();
  /** Slack's clock minus this Mac's, from the Date of its answers. */
  let ahead: number | null = null;

  async function call(method: string, params: Record<string, string>, o: { sending?: boolean; key?: string } = {}): Promise<{ body: Answer; scopes: string | null }> {
    const my = cur;
    const key = o.key ?? ports.key.get();
    if (!key) throw new ConnectorError('not-connected', 'no Slack key on this Mac');
    const wait = o.key ? 0 : (my.rest.get(method) ?? 0) - now();
    if (wait > 0) throw new ConnectorError('rate', `${method}: Slack asked to wait`, { retryAfterMs: wait });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    const sent = o.sending ? 'unknown' as const : 'no' as const;
    try {
      let res: Response;
      try {
        res = await ports.fetch(API + method, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
          body: new URLSearchParams(params).toString(),
          signal: ac.signal,
        });
      } catch (e) {
        throw new ConnectorError('offline', `${method}: can't reach Slack`, { sent: neverLeft(e as NetError) ? 'no' : sent });
      }
      const date = Date.parse(res.headers.get('date') ?? '');
      if (Number.isFinite(date)) ahead = date - now();
      if (res.status === 429) {
        const s = Number(res.headers.get('retry-after'));
        const ms = (Number.isFinite(s) && s > 0 ? s : 60) * 1000;
        if (!o.key) my.rest.set(method, now() + ms);
        throw new ConnectorError('rate', `${method}: Slack asked to wait`, { retryAfterMs: ms });
      }
      let body: Answer;
      try { body = await res.json() as Answer; } catch { throw new ConnectorError('error', `${method}: HTTP ${res.status}`, { sent }); }
      if (body?.ok === true) return { body, scopes: res.headers.get('x-oauth-scopes') };
      const code = typeof body?.error === 'string' ? body.error.replace(/[^a-z0-9_]/gi, '').slice(0, 60) : `http_${res.status}`;
      if (AUTH.has(code)) { if (!o.key) my.me = null; throw new ConnectorError('auth', code); }
      if (code === 'missing_scope') {
        throw new ConnectorError('scope', code, { needed: String(body.needed ?? '').split(',').map((x) => x.trim()).filter(Boolean) });
      }
      if (code === 'ratelimited' || code === 'rate_limited') throw new ConnectorError('rate', code, { retryAfterMs: 60_000 });
      if (UNSURE.has(code) || res.status >= 500) throw new ConnectorError('error', code, { sent });
      throw new ConnectorError('rejected', code);
    } finally { clearTimeout(timer); }
  }

  /** `partial`: stop at the last page allowed instead of failing (a list to pick from). */
  async function pages<T>(method: string, params: Record<string, string>, field: string, size: number, partial = false): Promise<T[]> {
    const out: T[] = [];
    let cursor = '';
    for (let n = 0; n < MAX_PAGES; n++) {
      const { body } = await call(method, { ...params, limit: String(size), ...(cursor ? { cursor } : {}) });
      if (Array.isArray(body[field])) out.push(...body[field] as T[]);
      cursor = body.response_metadata?.next_cursor ?? '';
      if (!cursor) return out;
    }
    if (partial) return out;
    // Part of an answer would read as "the rest was deleted".
    throw new ConnectorError('error', `${method}: too long to read`);
  }

  async function check(key?: string): Promise<ConnectorAccount> {
    const my = cur;
    const { body, scopes } = await call('auth.test', {}, { key });
    const url = String(body.url ?? '');
    if (!/^https:\/\/[a-z0-9.-]+\.slack\.com\/$/i.test(url) || !body.user_id || !body.team_id) throw new ConnectorError('error', 'auth.test: unexpected answer');
    // It would post as the app, not as the user.
    if (body.bot_id) throw new ConnectorError('auth', 'a bot token');
    if (key === undefined) my.me = { user: String(body.user_id), url };
    const has = scopes === null ? null : new Set(scopes.split(',').map((s) => s.trim()));
    return {
      workspace: String(body.team_id), workspaceName: String(body.team ?? ''), user: String(body.user_id), userName: String(body.user ?? ''),
      missing: has ? SLACK_SCOPES.filter((s) => !has.has(s)) : [],
    };
  }
  async function self(): Promise<Me> {
    const my = cur;
    if (!my.me) await check();
    return my.me!;
  }

  /** The whole directory: only for picking somebody. */
  async function userList(): Promise<SlackUser[]> {
    const my = cur;
    if (my.users && now() - my.users.at < LIST_TTL_MS) return my.users.list;
    const list = await pages<SlackUser>('users.list', {}, 'members', 1000, true);
    my.users = { at: now(), list };
    for (const u of list) my.people.set(u.id, u);
    return list;
  }
  const nameOf = (u: SlackUser | undefined): string | null =>
    (u && (u.profile?.display_name || u.profile?.real_name || u.real_name || u.name)) || null;

  /** Names for these ids, as far as they can be had: a missing name never fails a read. */
  async function names(ids: Iterable<string>): Promise<(id: string) => string | null> {
    const { people } = cur;
    // One by one, each asked once: a read never needs the whole directory, and
    // a guest from another company isn't in it.
    for (const id of [...new Set(ids)].filter((x) => !people.has(x)).slice(0, 20)) {
      try {
        const { body } = await call('users.info', { user: id });
        people.set(id, (body.user as SlackUser | undefined) ?? { id });
      } catch (e) {
        if (!(e instanceof ConnectorError) || e.kind !== 'rejected') break; // later
        people.set(id, { id });
      }
    }
    return (id) => nameOf(people.get(id));
  }

  const linkBy = (who: Me, chat: string, id: string, thread: string | null): string => {
    const base = `${who.url}archives/${encodeURIComponent(chat)}/p${id.replace('.', '')}`;
    return thread && thread !== id ? `${base}?thread_ts=${encodeURIComponent(thread)}&cid=${encodeURIComponent(chat)}` : base;
  };

  const threadOf = (m: SlackMessage): string | null => (m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null);
  const found = (who: Me, chat: string, m: SlackMessage): FoundMessage => ({
    id: m.ts, at: slackTime(m.ts), thread: threadOf(m), by: m.user ?? m.bot_id ?? null, link: linkBy(who, chat, m.ts, threadOf(m)),
  });

  async function readable(who: Me, chat: string, raw: SlackMessage[]): Promise<ReadMessage[]> {
    const seen = new Map<string, SlackMessage>();
    for (const m of raw) if (m.ts && SAID.has(m.subtype ?? '')) seen.set(m.ts, m);
    const list = [...seen.values()].sort((a, b) => slackTime(a.ts) - slackTime(b.ts));
    const ids = list.flatMap((m) => [...(m.user ? [m.user] : []), ...[...(m.text ?? '').matchAll(/<@([A-Z0-9]+)/g)].map((x) => x[1])]);
    const name = await names(ids);
    return list.map((m) => {
      const deleted = m.subtype === 'tombstone';
      const files = (m.files ?? []).map((f) => `[${f.title || f.name || 'file'}]`);
      return {
        ...found(who, chat, m), mine: m.user === who.user, deleted,
        author: (m.user && name(m.user)) || m.username || m.bot_profile?.name || null,
        text: deleted ? '' : [slackText(m.text ?? '', name), ...files].filter(Boolean).join(' '),
      };
    });
  }

  async function thread(chat: string, ts: string, between: Record<string, string> = {}): Promise<SlackMessage[]> {
    try {
      return await pages<SlackMessage>('conversations.replies', { channel: chat, ts, ...between }, 'messages', 999);
    } catch (e) {
      if (e instanceof ConnectorError && e.message === 'thread_not_found') return []; // the first message is gone
      throw e;
    }
  }

  /** What was said in the threads under these messages of a direct chat — not the messages themselves: the history just read says how they are now. */
  async function threadsUnder(chat: string, heads: SlackMessage[]): Promise<SlackMessage[]> {
    const { threads } = cur;
    const all = heads.map((m) => ({ ts: m.ts, key: `${chat}|${m.ts}`, sig: `${m.reply_count}|${m.latest_reply ?? ''}` }));
    const same = (t: { key: string; sig: string }): boolean => threads.get(t.key)?.sig === t.sig;
    // An edit inside a thread changes neither count nor time, so the ones read
    // longest ago are read again too, a few each time.
    const again = all.filter(same).sort((a, b) => threads.get(a.key)!.at - threads.get(b.key)!.at).slice(0, THREADS_AGAIN);
    const ask = new Set([...all.filter((x) => !same(x)), ...again]);
    for (const t of ask) threads.set(t.key, { sig: t.sig, at: now(), list: (await thread(chat, t.ts)).filter((m) => m.ts !== t.ts) });
    return all.flatMap((t) => threads.get(t.key)!.list);
  }

  return {
    id: 'slack',
    name: 'Slack',
    maxLength: MAX_TEXT,
    // A locked Keychain throws: not connected for now, and nothing is lost.
    hasKey() { try { return !!ports.key.get(); } catch { return false; } },
    setKey(key) { cur = fresh(); ports.key.set(key); },
    check,
    link: (chat, id, ts) => (cur.me ? linkBy(cur.me, chat, id, ts) : ''),
    // The Date header is in whole seconds, and read a moment after it was written.
    clock: () => (ahead === null ? { now: now(), within: 120_000 } : { now: now() + ahead, within: 5_000 }),

    async send(chat, text, { thread: ts }) {
      // Asked first: once it is out, nothing else may be needed to say where it is.
      const my = cur;
      const who = await self();
      if (cur !== my) throw new ConnectorError('error', 'the key was changed'); // not sent
      const { body } = await call('chat.postMessage', {
        channel: chat.chat, text: slackEscape(text), ...(ts ? { thread_ts: ts } : {}),
      }, { sending: true });
      if (typeof body.ts !== 'string') throw new ConnectorError('error', 'chat.postMessage: no message id', { sent: 'unknown' });
      return found(who, chat.chat, { ts: body.ts, user: who.user, ...(ts ? { thread_ts: ts } : {}) });
    },

    async fetchReplies(w: ReplyWatch) {
      const who = await self();
      if (!w.sent.length) return [];
      if (w.scope === 'thread') return readable(who, w.chat, await thread(w.chat, w.sent[0].id));
      // A day after each message sent; days that touch are read as one.
      const spans: Array<{ from: string; to: number }> = [];
      for (const s of w.sent) {
        const last = spans.at(-1);
        if (last && s.at <= last.to) last.to = Math.max(last.to, s.at + REPLY_WINDOW_MS);
        else spans.push({ from: s.id, to: s.at + REPLY_WINDOW_MS });
      }
      const raw: SlackMessage[] = [];
      for (const s of spans) {
        raw.push(...await pages<SlackMessage>('conversations.history', { channel: w.chat, oldest: s.from, latest: slackTs(s.to), inclusive: 'true' }, 'messages', 999));
      }
      // What is typed in a thread is not in the history, whoever began it.
      raw.push(...await threadsUnder(w.chat, raw.filter((m) => (m.reply_count ?? 0) > 0)));
      return readable(who, w.chat, raw);
    },

    async targets() {
      const my = cur;
      const { user } = await self();
      const everybody = await userList();
      if (!my.channels || now() - my.channels.at >= LIST_TTL_MS) {
        const list = await pages<SlackChannel>('users.conversations', { types: 'public_channel,private_channel', exclude_archived: 'true' }, 'channels', 999, true);
        my.channels = { at: now(), list };
        for (const c of list) if (c.name) my.chatNames.set(c.id, `#${c.name}`);
      }
      const people: ConnectorTarget[] = everybody
        .filter((u) => u.id !== user && !u.deleted && !u.is_bot && u.id !== 'USLACKBOT' && nameOf(u))
        .map((u) => ({ source: 'slack', id: u.id, kind: 'person', name: nameOf(u)!, ...(u.real_name && u.real_name !== nameOf(u) ? { detail: u.real_name } : {}) }));
      const rooms: ConnectorTarget[] = my.channels.list.filter((c) => c.name).map((c) => ({ source: 'slack', id: c.id, kind: 'channel', name: `#${c.name}` }));
      return [...people, ...rooms].sort((a, b) => a.name.localeCompare(b.name));
    },

    async open(target): Promise<ConnectorChat> {
      if (target.kind === 'channel') return { chat: target.id, scope: 'thread' };
      const my = cur;
      const { body } = await call('conversations.open', { users: target.id });
      const id = (body.channel as { id?: string } | undefined)?.id;
      if (!id) throw new ConnectorError('error', 'conversations.open: unexpected answer');
      my.chatNames.set(id, target.name);
      return { chat: id, scope: 'day' };
    },

    async chatName(chat) {
      const { chatNames } = cur;
      const known = chatNames.get(chat);
      if (known) return known;
      const { body } = await call('conversations.info', { channel: chat });
      const c = body.channel as SlackChannel | undefined;
      const name = c?.is_im && c.user ? (await names([c.user]))(c.user) : c?.name ? `#${c.name}` : null;
      if (name) chatNames.set(chat, name);
      return name;
    },

    async findSent(chat, text, { thread: ts, since, until, known }) {
      const who = await self();
      const between = { oldest: slackTs(since), latest: slackTs(until), inclusive: 'true' };
      const raw = ts ? await thread(chat.chat, ts, between)
        : await pages<SlackMessage>('conversations.history', { channel: chat.chat, ...between }, 'messages', 999);
      const hit = raw.filter((m) => m.user === who.user && SAID.has(m.subtype ?? '') && slackTime(m.ts) >= since && !known.has(m.ts))
        .filter((m) => sameAsSent(text, slackText(m.text ?? '', () => null)))
        .sort((a, b) => slackTime(a.ts) - slackTime(b.ts))[0];
      return hit ? found(who, chat.chat, hit) : null;
    },
  };
}
