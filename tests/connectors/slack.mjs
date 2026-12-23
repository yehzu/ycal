// The Slack connector against a fake Slack (HTTP answers as documented).
//   npm run test:connectors
import { DAY, M, MIN, OFFICE, PRIYA, T0, checker, clock, mac, readNow, rows, texts, write } from './harness.mjs';

const { check, done } = checker();
const TOKEN = 'test-key-not-a-real-one';
const ALL = 'identify,' + M.SLACK_SCOPES.join(',');
const ts = (ms) => (ms / 1000).toFixed(6);

/** Slack, as much of it as is used. */
function slack(now) {
  const s = { calls: [], scopes: ALL, msgs: [], next: null, page: 200, users: [{ id: 'U0', name: 'me' }, { id: 'U1', profile: { display_name: 'Priya' }, real_name: 'Priya Nair' }, { id: 'U3', name: 'gone', deleted: true }, { id: 'B9', name: 'bot', is_bot: true }] };
  s.add = (channel, user, text, o = {}) => { const m = { channel, user, text, ts: ts(now.t), ...o }; now.t += 1000; s.msgs.push(m); return m.ts; };
  const paged = (list, q, field) => { const from = Number(q.cursor ?? 0); const to = from + Math.min(Number(q.limit ?? 100), s.page); return { ok: true, [field]: list.slice(from, to), response_metadata: { next_cursor: to < list.length ? String(to) : '' } }; };
  const api = {
    'auth.test': () => ({ ok: true, url: 'https://northwind.slack.com/', team: 'Northwind', team_id: 'T1', user: 'me', user_id: 'U0' }),
    'users.list': (q) => paged(s.users, q, 'members'),
    'users.info': (q) => (q.user === 'UX' ? { ok: true, user: { id: 'UX', real_name: 'Partner Person' } } : { ok: false, error: 'user_not_found' }),
    'users.conversations': (q) => paged([{ id: 'C1', name: 'office-move' }], q, 'channels'),
    'conversations.info': (q) => ({ ok: true, channel: q.channel === 'D1' ? { id: 'D1', is_im: true, user: 'U1' } : { id: q.channel, name: 'office-move' } }),
    'conversations.open': () => ({ ok: true, channel: { id: 'D1' } }),
    'chat.postMessage': (q) => ({ ok: true, channel: q.channel, ts: s.add(q.channel, 'U0', q.text, q.thread_ts ? { thread_ts: q.thread_ts } : {}) }),
    'conversations.history': (q) => paged(s.msgs.filter((m) => m.channel === q.channel && (!m.thread_ts || m.thread_ts === m.ts) && Number(m.ts) >= Number(q.oldest) && (!q.latest || Number(m.ts) <= Number(q.latest)))
      .map((m) => { const n = s.msgs.filter((x) => x.thread_ts === m.ts && x !== m).length; return n ? { ...m, thread_ts: m.ts, reply_count: n } : m; }).reverse(), q, 'messages'),
    'conversations.replies': (q) => { const l = s.msgs.filter((m) => m.channel === q.channel && (m.ts === q.ts || m.thread_ts === q.ts)); return l.length ? paged(l, q, 'messages') : { ok: false, error: 'thread_not_found' }; },
  };
  s.fetch = async (url, init) => {
    const method = url.split('/').at(-1); const q = Object.fromEntries(new URLSearchParams(init.body));
    s.calls.push({ method, q, auth: init.headers.Authorization, url });
    if (s.next && (!s.next.on || s.next.on === method)) { const n = s.next; s.next = null; if (n.after) api[method](q); if (n.throw) throw n.throw; return new Response(n.text ?? JSON.stringify(n.body), { status: n.status ?? 200, headers: n.headers ?? {} }); }
    return new Response(JSON.stringify(api[method](q)), { headers: { 'x-oauth-scopes': s.scopes } });
  };
  return s;
}
function world() {
  const now = clock(); const s = slack(now); let key = TOKEN;
  const connector = M.createSlackConnector({ key: { get: () => key, set: (k) => { key = k; } }, fetch: s.fetch, now });
  return { s, m: mac({ now, connector }), connector, key: () => key };
}
const netError = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

{
  const { s, m } = world();
  const w = await write(m, { target: OFFICE, text: 'Is <b> & "c" ok?' });
  const post = s.calls.find((c) => c.method === 'chat.postMessage');
  check('sends with the user\'s token, escaped, to the channel', w.result.ok && post.auth === `Bearer ${TOKEN}` && post.q.channel === 'C1' && post.q.text === 'Is &lt;b&gt; &amp; "c" ok?' && !('thread_ts' in post.q));
  check('only ever talks to slack.com', s.calls.every((c) => c.url.startsWith('https://slack.com/api/')));
  const root = s.msgs[0].ts;
  s.add('C1', 'U1', 'Hey <@U0>, see <https://a.b/c|the plan> &amp; <#C2|general> <!here>', { thread_ts: root });
  s.add('C1', 'U1', 'joined', { subtype: 'channel_join', thread_ts: root });
  s.add('C1', 'UX', 'from outside', { thread_ts: root });
  s.add('C1', undefined, 'build ok', { subtype: 'bot_message', bot_id: 'B1', username: 'CI', thread_ts: root });
  s.add('C1', 'U1', '', { subtype: 'file_share', files: [{ title: 'plan.pdf' }], thread_ts: root });
  s.add('C1', 'U1', 'not in the thread');
  await readNow(m);
  const r = rows(m)[0];
  check('the thread reads as words, joins are not replies', JSON.stringify(texts(r)) === JSON.stringify(['Is <b> & "c" ok?', 'Hey @me, see the plan & #general @here', 'from outside', 'build ok', '[plan.pdf]']), texts(r));
  check('names: a colleague, a guest from another company, a bot', r.messages.slice(1, 4).map((x) => x.author).join() === 'Priya,Partner Person,CI', r.messages.map((x) => x.author));
  check('links open the message in its thread', r.messages[0].link === `https://northwind.slack.com/archives/C1/p${root.replace('.', '')}` && r.messages[1].link.endsWith(`?thread_ts=${root}&cid=C1`), r.messages[1].link);
  check('the token is nowhere in the view or the files', !JSON.stringify([m.service.view(), m.disk]).includes(TOKEN));
}
{
  const { s, m } = world();
  await write(m, { target: PRIYA, text: 'Lunch?' });
  const mineTs = s.msgs[0].ts;
  s.add('D1', 'U1', 'sure'); s.add('D1', 'U1', 'noon', { thread_ts: mineTs });
  await readNow(m);
  check('direct chat: what is said after, and the thread under your message', JSON.stringify(texts(rows(m)[0])) === JSON.stringify(['Lunch?', 'sure', 'noon']), texts(rows(m)[0]));
  const h = s.calls.filter((c) => c.method === 'conversations.history').at(-1).q;
  check('…asked for exactly from your message to a day after it', h.oldest === mineTs && Math.abs(Number(h.latest) - Number(mineTs) - DAY / 1000) < 0.001, h);
  check('the chat is named after the person', rows(m)[0].chatName === 'Priya Nair' && rows(m)[0].scope === 'day');
  s.page = 1; s.add('D1', 'U1', 'p2'); s.add('D1', 'U1', 'p3'); await readNow(m);
  check('every page is read', texts(rows(m)[0]).includes('p2') && texts(rows(m)[0]).includes('p3') && rows(m)[0].messages.every((x) => !x.deleted));
}
{
  const { s, m } = world(); await write(m, { target: OFFICE, text: 'Root' });
  s.add('C1', 'U1', 'reply', { thread_ts: s.msgs[0].ts }); await readNow(m);
  s.msgs.length = 0; await readNow(m);
  check('a thread deleted in Slack: the row stays and says so', rows(m)[0].messages.length === 2 && rows(m)[0].messages.every((x) => x.deleted && x.text === null));
}
{ // how each failure of a send is taken
  const cases = [
    ['no network at all', { throw: netError('ENOTFOUND') }, 'not-sent', 'offline'],
    ['cut off half-way', { throw: netError('ECONNRESET') }, 'checking'],
    ['time out', { throw: new DOMException('aborted', 'AbortError') }, 'checking'],
    ['Slack broke (500)', { status: 500, text: '<html>' }, 'checking'],
    ['internal_error', { body: { ok: false, error: 'internal_error' } }, 'checking'],
    ['429', { status: 429, text: '', headers: { 'retry-after': '7' } }, 'not-sent', 'rate'],
    ['token_revoked', { body: { ok: false, error: 'token_revoked' } }, 'not-sent', 'auth'],
    ['missing_scope', { body: { ok: false, error: 'missing_scope', needed: 'chat:write' } }, 'not-sent', 'scope'],
    ['not_in_channel', { body: { ok: false, error: 'not_in_channel' } }, 'not-sent', 'rejected'],
  ];
  for (const [name, answer, state, kind] of cases) {
    const { s, m } = world(); s.next = { on: 'chat.postMessage', ...answer };
    await write(m, { target: OFFICE, text: 'x marks' });
    const d = m.service.view().drafts[0];
    check(`${name}: ${state}${kind ? ` (${kind})` : ''}`, d?.state === state && (!kind || d.problem.kind === kind), d);
    if (kind === 'rate') check('…waits as long as Slack says', d.problem.retryAt === m.now() + 7000);
    if (kind === 'scope') check('…names the permission', d.problem.needed[0] === 'chat:write');
  }
  const { s, m } = world(); s.next = { on: 'chat.postMessage', after: true, throw: netError('ECONNRESET') };
  const w = await write(m, { target: OFFICE, text: 'See https://a.b 😀 &co' });
  check('cut off, but it went out: found again', w.result.ok && s.msgs.length === 1 && m.service.view().drafts.length === 0);
  const e = world(); e.s.next = { on: 'chat.postMessage', throw: netError('ECONNRESET') };
  const orig = e.s.fetch; void orig;
  e.s.msgs.push({ channel: 'C1', user: 'U0', ts: ts(T0 + 1000), text: 'See <https://a.b> :grinning: &amp;co' });
  const w2 = await write(e.m, { target: OFFICE, text: 'See https://a.b 😀 &co' });
  check('…also as Slack writes it back: links marked up, emoji by name', w2.result.ok && e.m.service.view().drafts.length === 0);
}
{
  const { s, m, connector } = world(); s.scopes = ALL.replace('chat:write,', '');
  await m.service.targets(); let v = m.service.view().sources[0];
  check('a missing permission is named as soon as the key is checked', v.problem === 'scope' && v.needed.join() === 'chat:write' && v.account === 'me' && v.workspace === 'Northwind', v);
  s.scopes = ALL; m.now.t += 2 * MIN; await m.service.targets(); v = m.service.view().sources[0];
  check('…and once it was added, no new key is needed', v.problem === null && v.needed.length === 0, v);
  const t = (await connector.targets()).map((x) => x.name);
  check('people and channels to pick from: not yourself, bots or people who left', t.join() === '#office-move,Priya', t);
}
{
  const { s, m, key } = world(); s.next = { on: 'auth.test', body: { ok: false, error: 'invalid_auth' } };
  check('a refused key is not kept', !(await m.service.connect('slack', 'bad')).ok && key() === null);
  const e = world(); e.s.next = { on: 'auth.test', body: { ok: true, url: 'https://evil.example/', team_id: 'T1', user_id: 'U0' } };
  await e.m.service.targets();
  check('links are only ever built on slack.com', e.connector.link('C1', '1.2', null) === '');
}
done();
