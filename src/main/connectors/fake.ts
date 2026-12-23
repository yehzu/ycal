// A connector with no network, for the suite and the demo (YCAL_DEMO_DATA on
// an unpackaged build). Being the second implementation, it is also what
// shows the screens and the service know nothing about Slack.

import { REPLY_WINDOW_MS, type ConnectorTarget } from '@shared/connectors';
import { ConnectorError, type Connector, type ReadMessage } from './types';

interface Said { chat: string; id: string; at: number; thread: string | null; by: string; text: string; deleted: boolean }

export interface FakeConnector extends Connector {
  /** Somebody else (or you, in the source's own app) writes. */
  say(chat: string, text: string, o?: { by?: string; thread?: string | null; at?: number }): string;
  edit(id: string, text: string): void;
  erase(id: string): void;
  /** The next send fails like this; `landed`: it went out all the same. */
  failNextSend(e: ConnectorError, landed?: boolean): void;
  /** Every call fails like this until cleared. */
  down: ConnectorError | null;
  said: Said[];
  calls: string[];
}

export const FAKE_ME = 'U0ME';

export function createFakeConnector(o: { id?: string; name?: string; clock?: () => number; people?: Record<string, string>; channels?: Record<string, string>; connected?: boolean } = {}): FakeConnector {
  const id = o.id ?? 'slack';
  const people = o.people ?? { U1: 'Priya Nair', U2: 'Jonas Reed' };
  const channels = o.channels ?? { C1: '#office-move' };
  let key: string | null = o.connected === false ? null : 'fake';
  let failure: { e: ConnectorError; landed: boolean } | null = null;
  let last = 0;
  const said: Said[] = [];
  const link = (chat: string, mid: string): string => `https://example.com/${chat}/${mid}`;
  const f: FakeConnector = {
    id, name: o.name ?? 'Slack', maxLength: 4000, said, calls: [], down: null, link,
    hasKey: () => key !== null,
    setKey(k) { key = k; },
    say(chat, text, x = {}) {
      // Ids grow with time and never repeat, like Slack's.
      const at = Math.max(x.at ?? (o.clock ?? Date.now)(), x.at === undefined ? last + 1 : 0);
      last = Math.max(last, at);
      said.push({ chat, id: String(at), at, thread: x.thread ?? null, by: x.by ?? (chat.startsWith('D') ? chat.slice(1) : 'U2'), text, deleted: false });
      return String(at);
    },
    edit(mid, text) { said.find((m) => m.id === mid)!.text = text; },
    erase(mid) { said.splice(said.findIndex((m) => m.id === mid), 1); },
    failNextSend(e, landed = false) { failure = { e, landed }; },
    clock: () => ({ now: (o.clock ?? Date.now)(), within: 1000 }),
    async check(k) { if (k === undefined) use('check'); else if (f.down) throw f.down; return { workspace: 'W1', workspaceName: 'Northwind', user: FAKE_ME, userName: 'me', missing: [] }; },
    async send(chat, text, x) {
      use('send');
      const fail = failure; failure = null;
      if (fail && !fail.landed) throw fail.e;
      const mid = f.say(chat.chat, text, { by: FAKE_ME, thread: x.thread });
      if (fail) throw fail.e;
      return { id: mid, at: Number(mid), thread: x.thread, by: FAKE_ME, link: link(chat.chat, mid) };
    },
    async fetchReplies(w) {
      use('fetchReplies');
      const ids = new Set(w.sent.map((s) => s.id));
      return said.filter((m) => m.chat === w.chat && (ids.has(m.id) || (m.thread !== null && ids.has(m.thread))
        || (w.scope === 'day' && m.thread === null && w.sent.some((s) => m.at >= s.at && m.at <= s.at + REPLY_WINDOW_MS))))
        .map((m): ReadMessage => ({
          id: m.id, at: m.at, thread: m.thread, by: m.by, link: link(m.chat, m.id), mine: m.by === FAKE_ME,
          author: m.by === FAKE_ME ? 'me' : people[m.by] ?? null, text: m.text, deleted: m.deleted,
        }));
    },
    async targets(): Promise<ConnectorTarget[]> {
      use('targets');
      return [
        ...Object.entries(people).map(([k, name]) => ({ source: id, id: k, kind: 'person' as const, name })),
        ...Object.entries(channels).map(([k, name]) => ({ source: id, id: k, kind: 'channel' as const, name })),
      ];
    },
    async open(t) { use('open'); return t.kind === 'channel' ? { chat: t.id, scope: 'thread' } : { chat: `D${t.id}`, scope: 'day' }; },
    async chatName(chat) { use('chatName'); return channels[chat] ?? people[chat.slice(1)] ?? null; },
    async findSent(chat, text, x) {
      use('findSent');
      const m = said.find((s) => s.chat === chat.chat && s.by === FAKE_ME && s.at >= x.since && s.at <= x.until && !x.known.has(s.id) && s.thread === x.thread && s.text === text);
      return m ? { id: m.id, at: m.at, thread: m.thread, by: m.by, link: link(m.chat, m.id) } : null;
    },
  };
  function use(what: string): void {
    f.calls.push(what);
    if (key === null) throw new ConnectorError('not-connected', 'no key');
    if (f.down) throw f.down;
  }
  return f;
}
