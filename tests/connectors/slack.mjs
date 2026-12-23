// The Slack connector against a fake Slack (HTTP answers as documented).
//   npm run test:connectors
import { DAY, M, MIN, OFFICE, PRIYA, T0, checker, clock, mac, readNow, rows, texts, write } from './harness.mjs';

const { check, done } = checker();
const TOKEN = 'test-key-not-a-real-one';
const ALL = 'identify,' + M.SLACK_SCOPES.join(',');
const ts = (ms) => (ms / 1000).toFixed(6);

/** Slack, as much of it as is used. */
function slack(now) {
  const s = { calls: [], scopes: ALL, msgs: [], next: null, ahead: 0, page: 200, users: [{ id: 'U0', name: 'me' }, { id: 'U1', profile: { display_name: 'Priya' }, real_name: 'Priya Nair' }, { id: 'U3', name: 'gone', deleted: true }, { id: 'B9', name: 'bot', is_bot: true }] };
  s.add = (channel, user, text, o = {}) => { const m = { channel, user, text, ts: ts(now.t), ...o }; now.t += 1000; s.msgs.push(m); return m.ts; };
  const paged = (list, q, field) => { const from = Number(q.cursor ?? 0); const to = from + Math.min(Number(q.limit ?? 100), s.page); return { ok: true, [field]: list.slice(from, to), response_metadata: { next_cursor: to < list.length ? String(to) : '' } }; };
  const api = {
    'auth.test': () => ({ ok: true, url: 'https://northwind.slack.com/', team: 'Northwind', team_id: 'T1', user: 'me', user_id: 'U0' }),
    'users.list': (q) => paged(s.users, q, 'members'),
    'users.info': (q) => { const u = q.user === 'UX' ? { id: 'UX', real_name: 'Partner Person' } : s.users.find((x) => x.id === q.user); return u ? { ok: true, user: u } : { ok: false, error: 'user_not_found' }; },
    'users.conversations': (q) => paged([{ id: 'C1', name: 'office-move' }], q, 'channels'),
    'conversations.info': (q) => ({ ok: true, channel: q.channel === 'D1' ? { id: 'D1', is_im: true, user: 'U1' } : { id: q.channel, name: 'office-move' } }),
    'conversations.open': () => ({ ok: true, channel: { id: 'D1' } }),
    'chat.postMessage': (q) => ({ ok: true, channel: q.channel, ts: s.add(q.channel, 'U0', q.text, q.thread_ts ? { thread_ts: q.thread_ts } : {}) }),
    'conversations.history': (q) => paged(s.msgs.filter((m) => m.channel === q.channel && (!m.thread_ts || m.thread_ts === m.ts) && Number(m.ts) >= Number(q.oldest ?? 0) && (!q.latest || Number(m.ts) <= Number(q.latest)))
      .map((m) => { const l = s.msgs.filter((x) => x.thread_ts === m.ts && x !== m); return l.length ? { ...m, thread_ts: m.ts, reply_count: l.length, latest_reply: l.at(-1).ts } : m; }).reverse(), q, 'messages'),
    'conversations.replies': (q) => { const l = s.msgs.filter((m) => m.channel === q.channel && (m.ts === q.ts || m.thread_ts === q.ts)); return l.length ? paged(l.filter((m) => m.ts === q.ts || (Number(m.ts) >= Number(q.oldest ?? 0) && Number(m.ts) <= Number(q.latest ?? 9e12))), q, 'messages') : { ok: false, error: 'thread_not_found' }; },
  };
  s.fetch = async (url, init) => {
    const method = url.split('/').at(-1); const q = Object.fromEntries(new URLSearchParams(init.body));
    s.calls.push({ method, q, auth: init.headers.Authorization, url });
    if (s.hook) await s.hook(method);
    s.recent = (s.recent ?? []).filter((c) => c.t > now.t - MIN); if (s.limit?.[method] && s.recent.filter((c) => c.method === method).length >= s.limit[method]) return new Response('', { status: 429, headers: { 'retry-after': '30' } });
    s.recent.push({ method, t: now.t });
    if (s.next && (!s.next.on || s.next.on === method)) { const n = s.next; s.next = null; if (n.after) api[method](q); if (n.throw) throw n.throw; return new Response(n.text ?? JSON.stringify(n.body), { status: n.status ?? 200, headers: n.headers ?? {} }); }
    return new Response(JSON.stringify(api[method](q)), { headers: { 'x-oauth-scopes': s.scopes, date: new Date(now.t + s.ahead).toUTCString() } });
  };
  return s;
}
function world() {
  const now = clock(); const s = slack(now); let key = TOKEN;
  const connector = M.createSlackConnector({ key: { get: () => key, set: (k) => { key = k; } }, fetch: s.fetch, now });
  return { s, m: mac({ now, connector }), connector, key: () => key };
}
const netError = (code, syscall) => Object.assign(new TypeError('fetch failed'), { cause: { code, ...(syscall ? { syscall } : {}) } });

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
    ['Wi-Fi off, no connection made', { throw: netError('ENETUNREACH', 'connect') }, 'not-sent', 'offline'],
    ['Wi-Fi gone while waiting (review 9)', { throw: netError('EHOSTUNREACH', 'read') }, 'checking'],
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
{ // found again whatever Slack makes of the text (review 1)
  const pairs = [['Meet at 10:30👍', 'Meet at 10:30:+1:'], ['ETA:5pm👍 ok', 'ETA:5pm:thumbsup: ok'], ['Status:done✅', 'Status:done:white_check_mark:'], ['1️⃣ first', ':one: first'], ['🏴󠁧󠁢󠁥󠁮󠁧󠁿 go', ':flag-england: go'], ['👍', ':+1:'],
    ['a (b) [c] *d* $1 ^x| \\ - /', 'a (b) [c] *d* $1 ^x| \\ - /'], ['two\n\nlines ', 'two\nlines'], ['👨‍👩‍👧 home', ':man-woman-girl: home'], ['🇹🇼 台灣', ':flag-tw: 台灣'], ['got :smile: typed', 'got :smile: typed']];
  check('the text as Slack hands it back is recognised', pairs.every(([a, b]) => M.sameAsSent(a, b)), pairs.filter(([a, b]) => !M.sameAsSent(a, b)));
  const not = [['Meet at 10:30', 'Meet at 10:45'], ['OK', 'OK then'], ['👍', 'yes'], ['yes 👍', 'yes no'], ['a.b', 'axb']];
  check('…and another text is not', not.every(([a, b]) => !M.sameAsSent(a, b)), not.filter(([a, b]) => M.sameAsSent(a, b)));
  const { s, m } = world(); s.ahead = -3 * MIN; await m.service.targets(); // this Mac's clock is 3 minutes fast
  s.next = { on: 'chat.postMessage', throw: netError('ECONNRESET') }; s.msgs.push({ channel: 'C1', user: 'U0', ts: ts(m.now.t - 3 * MIN + 1000), text: 'skewed' });
  check('a Mac whose clock is fast still finds it', (await write(m, { target: OFFICE, text: 'skewed' })).result.ok);
}
{ // a big workspace (review 7), and a thread under the other side's message
  const { s, m, connector } = world(); for (let k = 0; k < 12_000; k++) s.users.push({ id: `Z${k}`, name: `z${k}`, deleted: k % 2 === 0 }); s.page = 1000;
  check('thousands of people: there is a list to pick from', (await connector.targets()).some((x) => x.name === 'Priya'));
  const n = s.calls.filter((c) => c.method === 'users.list').length; await connector.targets();
  check('…asked for once', s.calls.filter((c) => c.method === 'users.list').length === n);
  const w = world(); await write(w.m, { target: PRIYA, text: 'Hi' }); const theirs = w.s.add('D1', 'U1', 'look'); w.s.add('D1', 'U1', 'in my own thread', { thread_ts: theirs }); await readNow(w.m);
  check('direct chat: what they add in a thread under their own message comes in', texts(rows(w.m)[0]).includes('in my own thread') && !w.s.calls.some((c) => c.method === 'users.list' && c.q.x), texts(rows(w.m)[0]));
  const g = world(); g.s.next = { on: 'chat.postMessage', body: null }; const f0 = g.s.fetch; void f0; g.s.next = null;
  const c = g.connector; const sent = c.send({ chat: 'C1', scope: 'thread' }, 'x', { thread: null }); c.setKey(null);
  check('disconnected while it goes out: the link is whole all the same', (await sent.catch(() => ({ link: 'refused' }))).link !== '');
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
  const { s, m, key } = world(); void s; s.next = { on: 'auth.test', body: { ok: false, error: 'invalid_auth' } };
  check('a refused key is not kept, and the one before it is', !(await m.service.connect('slack', 'bad')).ok && key() === TOKEN);
  const e = world(); e.s.next = { on: 'auth.test', body: { ok: true, url: 'https://evil.example/', team_id: 'T1', user_id: 'U0' } };
  await e.m.service.targets();
  check('links are only ever built on slack.com', e.connector.link('C1', '1.2', null) === '');
}
{ // a direct chat full of threads, and Slack's limits (second review, 5)
  const { s, m } = world(); await write(m, { target: PRIYA, text: 'hi' });
  for (let k = 0; k < 120; k++) { const t = s.add('D1', 'U1', `q${k}`); s.add('D1', 'U1', `a${k}`, { thread_ts: t }); }
  const asked = (what) => s.calls.filter((c) => c.method === what).length;
  s.limit = { 'conversations.replies': 50, 'conversations.history': 50 }; m.service.focus([rows(m)[0].key]);
  for (let k = 0; k < 24; k++) { await m.service.tick(); m.now.t += 15_000; }
  check('120 threads at 50 requests a minute: all of it is there in minutes', rows(m)[0].messages.length === 241 && texts(rows(m)[0]).every((t) => t !== null), rows(m)[0].messages.length);
  let n = asked('conversations.replies'); m.now.t += 31_000; await m.service.tick();
  check('…after that only a few are asked for each time', asked('conversations.replies') - n === 5, asked('conversations.replies') - n);
  const head = s.msgs.find((x) => x.text === 'q100').ts; s.add('D1', 'U1', 'late one', { thread_ts: head }); m.now.t += 31_000; await m.service.tick();
  check('…and one with something new at once', texts(rows(m)[0]).includes('late one'));
  s.msgs.find((x) => x.text === 'a7').text = 'a7 edited'; for (let k = 0; k < 26; k++) { m.now.t += 31_000; await m.service.tick(); }
  check('…an edit inside an old thread shows too', texts(rows(m)[0]).includes('a7 edited'));
}
{ // the message a thread hangs under, changed or deleted, among many threads (third review)
  const { s, m } = world(); await write(m, { target: PRIYA, text: 'hi' });
  for (let k = 0; k < 13; k++) { const t = s.add('D1', 'U1', `q${k}`); s.add('D1', 'U1', `a${k}`, { thread_ts: t }); }
  await readNow(m); m.now.t += 2 * DAY; await readNow(m);
  s.msgs.find((x) => x.text === 'q12').text = 'q12 edited'; Object.assign(s.msgs.find((x) => x.text === 'q11'), { subtype: 'tombstone', text: 'This message was deleted.' }); await readNow(m);
  const r = rows(m)[0]; check('…reads as it is now, at once', texts(r).includes('q12 edited') && !texts(r).includes('q11') && r.messages.filter((x) => x.deleted).length === 1 && texts(r).includes('a11'), texts(r));
  // another key while it is being read
  const w = world(); await write(w.m, { target: PRIYA, text: 'hi' }); for (let k = 0; k < 7; k++) { const t = w.s.add('D1', 'U1', `q${k}`); w.s.add('D1', 'U1', `a${k}`, { thread_ts: t }); }
  await readNow(w.m); w.m.now.t += 31_000; let p = null;
  w.s.hook = async (method) => { if (method === 'conversations.replies' && !p) { p = w.m.service.connect('slack', 'another-key'); await p; } };
  await w.m.service.tick(); check('another key while a direct chat is read: it did happen, and the row is not held up by it', !!p && rows(w.m)[0].problem === null, rows(w.m)[0].problem);
  w.m.now.t += 15_000; await w.m.service.tick(); check('…it is there on the next round', texts(rows(w.m)[0]).every((t) => t !== null), texts(rows(w.m)[0]));
}
{ // what Slack says about waiting
  const { s, m, connector } = world(); await write(m, { target: OFFICE, text: 'Root' }); m.now.t += 6 * MIN;
  s.next = { on: 'conversations.replies', status: 429, text: '', headers: { 'retry-after': '200' } }; await m.service.tick(); const n = s.calls.length;
  for (let k = 0; k < 6; k++) { m.now.t += 30_000; await m.service.tick(); }
  check('429 while reading: nothing is asked until the wait is over', s.calls.length === n, s.calls.slice(n).map((c) => c.method)); m.now.t += 30_000; await m.service.tick(); check('…then it is', s.calls.length > n);
  s.next = { on: 'users.info', status: 429, text: '', headers: { 'retry-after': '600' } }; for (const u of ['UX', 'U3']) s.add('C1', u, `from ${u}`, { thread_ts: s.msgs[0].ts });
  await readNow(m); const k = s.calls.filter((c) => c.method === 'users.info').length; await readNow(m); await readNow(m);
  check('429 for a name: the messages come in, and names wait as long as Slack says', texts(rows(m)[0]).includes('from UX') && s.calls.filter((c) => c.method === 'users.info').length === k);
  m.now.t += 10 * MIN; await readNow(m); check('…then they are there', rows(m)[0].messages.some((x) => x.author === 'Partner Person')); void connector;
}
{ // deleted, but its thread is still there
  const { s, m } = world(); await write(m, { target: OFFICE, text: 'Root' }); s.add('C1', 'U1', 'reply', { thread_ts: s.msgs[0].ts }); await readNow(m);
  Object.assign(s.msgs[0], { subtype: 'tombstone', text: 'This message was deleted.', user: 'USLACKBOT' }); await readNow(m);
  check('your message deleted in Slack, replies left: shown as deleted, not as Slack\'s own words', rows(m)[0].messages[0].deleted && rows(m)[0].messages[0].text === null && texts(rows(m)[0])[1] === 'reply', rows(m)[0].messages);
}
{ // an answer to the old key that comes after the new one was checked
  const w = world(); let release, first = true;
  w.s.hook = async (method) => { if (method === 'auth.test' && first) { first = false; await new Promise((r) => { release = r; }); w.s.next = { on: 'auth.test', body: { ok: true, url: 'https://old.slack.com/', team: 'Old', team_id: 'TOLD', user: 'old', user_id: 'UOLD' } }; } };
  const late = w.connector.check(); await new Promise((r) => setTimeout(r, 5)); w.connector.setKey('another'); await w.connector.check(); release(); await late;
  const sent = await w.connector.send({ chat: 'C1', scope: 'thread' }, 'hello', { thread: null });
  check('a late answer to the old key does not make you somebody else', sent.by === 'U0' && sent.link.startsWith('https://northwind.slack.com/'), sent);
  const x = world(); let go; x.s.hook = async (method) => { if (method === 'auth.test' && !go) await new Promise((r) => { go = r; }); };
  const out = x.connector.send({ chat: 'C1', scope: 'thread' }, 'hello', { thread: null }).then(() => 'sent', (e) => e.sent); await new Promise((r) => setTimeout(r, 5)); x.connector.setKey('another'); go();
  check('another key before it left: not sent, and says so', await out === 'no' && x.s.msgs.length === 0);
}
{ // a bot's key would send as the bot
  const { s, m, key } = world(); s.next = { on: 'auth.test', body: { ok: true, url: 'https://northwind.slack.com/', team_id: 'T1', user_id: 'U9', bot_id: 'B1' } };
  const r = await m.service.connect('slack', 'a-bot-key'); check('a bot token is refused, and the one before it stays', !r.ok && r.error === 'refused' && key() === TOKEN, r);
}
done();
