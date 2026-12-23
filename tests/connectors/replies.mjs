// Which replies come in, and that three Macs agree on it.
//   npm run test:connectors
import { DAY, HOUR, JONAS, M, MIN, OFFICE, PRIYA, T0, checker, mac, readNow, restart, rows, sync, texts, write } from './harness.mjs';

const { check, done } = checker();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

{ // a channel: the thread only
  const m = mac(); const c = m.connector;
  await write(m, { target: OFFICE, text: 'Can the movers do Saturday?' });
  const root = c.said[0].id;
  m.now.t += HOUR;
  c.say('C1', 'Yes, January 9 works.', { thread: root });
  c.say('C1', 'Lunch anyone?');
  c.say('C1', 'I typed this in Slack', { thread: root, by: M.FAKE_ME });
  await readNow(m);
  check('channel: a reply in the thread comes in; the rest of the channel does not', same(texts(rows(m)[0]), ['Can the movers do Saturday?', 'Yes, January 9 works.']), rows(m));
  check('what you type in Slack yourself stays there', !JSON.stringify(rows(m)).includes('I typed this'));
  const at = rows(m)[0].at;
  m.now.t += 40 * DAY;
  c.say('C1', 'Much later', { thread: root });
  await readNow(m);
  check('channel: no time limit in a thread', texts(rows(m)[0]).includes('Much later'));
  check('the row keeps the time of its first message', rows(m)[0].at === at && at === Number(root));
}
{ // a direct chat: a day after each message sent
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'Free on Monday?' });
  const sent = c.said[0].at;
  c.say('DU1', 'last thing inside', { at: sent + DAY });
  c.say('DU1', 'first thing outside', { at: sent + DAY + 1 });
  m.now.t += DAY + HOUR;
  await readNow(m);
  check('direct chat: exactly a day, by the source\'s clock', same(texts(rows(m)[0]), ['Free on Monday?', 'last thing inside']), texts(rows(m)[0]));
  m.now.t += 2 * DAY;
  const row = rows(m)[0].key;
  const r = await write(m, { row, text: 'And Tuesday?' });
  check('replying keeps the row, and in a direct chat opens no thread', r.result.ok && rows(m).length === 1 && c.said.at(-1).thread === null);
  m.now.t += HOUR;
  c.say('DU1', 'Tuesday is fine');
  await readNow(m);
  check('direct chat: sending again takes replies in for another day', texts(rows(m)[0]).at(-1) === 'Tuesday is fine');
  check('…but not what was said between the two', !texts(rows(m)[0]).includes('first thing outside'));
  c.say('DU1', 'in the thread', { thread: c.said[0].id, at: m.now() });
  await readNow(m);
  check('direct chat: a reply typed in the thread under your message counts', texts(rows(m)[0]).includes('in the thread'));
}
{ // one person, two intents
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'About the move' });
  m.now.t += HOUR;
  c.say('DU1', 'answer to the first');
  m.now.t += HOUR;
  await write(m, { target: PRIYA, intentId: 'hiring', text: 'About the interview' });
  m.now.t += HOUR;
  c.say('DU1', 'answer after both');
  await readNow(m);
  const by = Object.fromEntries(rows(m).map((r) => [r.intentId, texts(r)]));
  check('two intents, one person: the reply goes only to the one sent last before it',
    same(by, { hiring: ['About the interview', 'answer after both'], office: ['About the move', 'answer to the first'] }), by);
  c.say('DU1', 'about the first one', { thread: c.said[0].id });
  await readNow(m);
  check('…unless it is typed in the thread of the other one', texts(rows(m).find((r) => r.intentId === 'office')).includes('about the first one'));
}
{ // taken off
  const m = mac(), peer = mac({ now: m.now, connector: m.connector }); const c = m.connector;
  await write(m, { target: PRIYA, text: 'Plate number?' });
  m.now.t += MIN;
  c.say('DU1', 'ABC-1234'); c.say('DU1', 'Thanks for the cookies');
  await readNow(m);
  const cookies = rows(m)[0].messages.find((x) => x.text === 'Thanks for the cookies').key;
  const own = rows(m)[0].messages[0].key;
  // The peer has the sent message, not the replies: it will find them itself, later.
  peer.disk.refs = M.mergeLww(peer.disk.refs, { version: 1, updatedAt: 0, entries: Object.fromEntries(Object.entries(m.disk.refs.entries).filter(([k]) => k === own || k.startsWith('r|'))) });
  check('remove takes a reply off', m.service.command({ type: 'remove', message: cookies }).ok && !texts(rows(m)[0]).includes('Thanks for the cookies'));
  await readNow(m); await readNow(m);
  check('…and reading again does not bring it back', same(texts(rows(m)[0]), ['Plate number?', 'ABC-1234']));
  m.now.t += HOUR;
  await readNow(peer);
  check('(the other Mac has found it by itself, later)', texts(rows(peer)[0]).includes('Thanks for the cookies'));
  sync(m, peer);
  check('…nor does another Mac that found it after it was removed', !rows(m)[0].messages.some((x) => x.key === cookies) && !rows(peer)[0].messages.some((x) => x.key === cookies));
  await readNow(peer); sync(m, peer);
  check('…nor its next read', !rows(m)[0].messages.some((x) => x.key === cookies));
  check('your own message can\'t be removed by itself', !m.service.command({ type: 'remove', message: own }).ok);
}
{ // Stop
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'One' });
  m.now.t += MIN; c.say('DU1', 'before'); await readNow(m);
  const key = rows(m)[0].key;
  m.service.command({ type: 'stop', row: key });
  m.now.t += MIN; c.say('DU1', 'after stop'); await readNow(m);
  check('Stop: nothing said after it comes in; what is there stays', same(texts(rows(m)[0]), ['One', 'before']) && rows(m)[0].stopped);
  m.now.t += MIN; await write(m, { row: key, text: 'Two' });
  m.now.t += MIN; c.say('DU1', 'again'); await readNow(m);
  check('…until you send again', same(texts(rows(m)[0]), ['One', 'before', 'Two', 'again']) && !rows(m)[0].stopped, texts(rows(m)[0]));
}
{ // three Macs
  const now = mac().now; const a = mac({ now }); const macs = [a, mac({ now, connector: a.connector }), mac({ now, connector: a.connector })];
  const c = a.connector;
  await write(macs[0], { target: PRIYA, text: 'from A' });
  now.t += MIN; await write(macs[1], { target: OFFICE, text: 'from B' });
  now.t += MIN; c.say('DU1', 'reply 1'); c.say('C1', 'reply 2', { thread: c.said[1].id });
  const meet = () => { for (let k = 0; k < 2; k++) for (const x of macs) for (const y of macs) if (x !== y) sync(x, y); };
  meet();
  for (const x of macs) await readNow(x);
  meet();
  const sig = macs.map((x) => M.lwwSignature(x.disk.refs));
  check('three Macs that read the same replies hold the same file', new Set(sig).size === 1);
  check('…each message once', Object.keys(a.disk.refs.entries).filter((k) => k.startsWith('m|')).length === 4 && rows(a).every((r) => new Set(r.messages.map((x) => x.key)).size === r.messages.length));
  const writes = macs.map((x) => x.refWrites);
  for (const x of macs) { await readNow(x); await readNow(x); }
  check('reading again writes nothing: no endless syncing', same(writes, macs.map((x) => x.refWrites)));
  macs[0].service.command({ type: 'stop', row: rows(a).find((r) => r.scope === 'day').key });
  now.t += 1; macs[1].service.command({ type: 'unfile', row: rows(a).find((r) => r.scope === 'thread').key });
  meet();
  check('changes made at once on two Macs both stay', macs.every((x) => rows(x).length === 1 && rows(x)[0].stopped));
}
{ // no text in the synced file
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'SECRET-OUT' });
  m.now.t += MIN; c.say('DU1', 'SECRET-IN'); await readNow(m);
  m.service.command({ type: 'seen', row: rows(m)[0].key });
  const body = JSON.stringify(m.disk.refs);
  check('synced file: no text, no names', texts(rows(m)[0]).includes('SECRET-IN') && !/SECRET|Priya|office-move/.test(body), body);
  const allowed = new Set(['dir', 'scope', 'at', 'link', 'thread', 'by', 'row', 'draft', 'id', 'none']);
  check('synced file: only the known fields', Object.values(m.disk.refs.entries).every((e) => typeof e.v !== 'object' || Object.keys(e.v).every((k) => allowed.has(k))));
  check('…and none on this Mac\'s disk once sent', !/SECRET/.test(m.disk.drafts ?? ''));
}
{ // what a Mac without the source sees; edits and deletes
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'Hi' });
  m.now.t += MIN; const id = c.say('DU1', 'first wording'); await readNow(m);
  check('new replies are counted until seen', rows(m)[0].unseen === 1 && (m.service.command({ type: 'seen', row: rows(m)[0].key }), rows(m)[0].unseen === 0));
  c.edit(id, 'second wording'); await readNow(m);
  check('an edited message reads as it does at the source', texts(rows(m)[0])[1] === 'second wording');
  c.erase(id); await readNow(m);
  check('a deleted one says so, and its text is gone', rows(m)[0].messages[1].deleted && texts(rows(m)[0])[1] === null);
  const other = mac({ now: m.now, connector: M.createFakeConnector({ clock: m.now, connected: false }) });
  other.disk.refs = structuredClone(m.disk.refs);
  await readNow(other);
  const v = other.service.view();
  check('no key on this Mac: the row is there with times and links, no text', v.rows.length === 1 && v.rows[0].messages.every((x) => x.text === null && !x.deleted && x.link.startsWith('https://')) && v.sources[0].problem === 'not-connected');
  const off = mac({ now: m.now }); off.connector.down = new M.ConnectorError('offline', 'x');
  off.disk.refs = structuredClone(m.disk.refs); await readNow(off);
  check('offline: same, and nothing is taken for deleted', off.service.view().sources[0].problem === 'offline' && rows(off)[0].messages.every((x) => x.text === null && !x.deleted));
  off.connector.down = null; off.connector.said.push(...c.said); off.now.t += 2 * MIN; await readNow(off);
  check('…and back online it reads by itself', off.service.view().sources[0].problem === null && texts(rows(off)[0])[0] === 'Hi');
}
{ // catching up, and how often
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'Hi' });
  c.say('DU1', 'while yCal was closed', { at: m.now() + HOUR });
  m.now.t += 5 * DAY;
  await readNow(m);
  check('a reply from while yCal was closed is found, days later', texts(rows(m)[0]).includes('while yCal was closed'));
  const row = (ageMs, scope, readTo = 0) => ({ stopped: false, until: scope === 'day' ? T0 + DAY - ageMs : null, readTo, messages: [{ at: T0 - ageMs }] });
  const every = (...a) => M.readEvery(row(...a.slice(1)), a[0], T0);
  check('a thread: often on screen, less and less in the background, for a year',
    every(true, HOUR, 'thread') === 30_000 && every(false, HOUR, 'thread') === 5 * MIN && every(false, 3 * DAY, 'thread') === 30 * MIN && every(false, 15 * DAY, 'thread') === DAY && every(false, 366 * DAY, 'thread') === null);
  check('a direct chat: until its last day was read after it was over',
    every(true, HOUR, 'day') === 30_000 && every(false, 9 * DAY, 'day') === 5 * MIN && every(true, 9 * DAY, 'day', T0 - 8 * DAY) === null);
  const busy = mac(); for (let k = 0; k < 20; k++) { await write(busy, { target: OFFICE, text: `m${k}` }); busy.now.t += 1000; }
  const reads = () => busy.connector.calls.filter((x) => x === 'fetchReplies').length;
  busy.connector.calls.length = 0; busy.now.t += 6 * MIN; await busy.service.tick();
  const bg = reads(); busy.connector.calls.length = 0; busy.service.focus(rows(busy).map((r) => r.key)); await busy.service.tick();
  check('one round reads 3 rows in the background, 8 on screen', bg === 3 && reads() === 8, [bg, reads()]);
  for (let k = 0; k < 4; k++) await busy.service.tick();
  check('…and gets to every row on screen in turn', reads() === 17, reads()); // the other 3 were read a moment ago
}
{ // yCal closed when the day ended (review 2)
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'Hi' }); c.say('DU1', 'two hours later', { at: m.now() + 2 * HOUR });
  m.now.t += 3 * DAY; const next = restart(m); await next.service.tick();
  check('closed when the day ended: the reply is found without opening the page', rows(next)[0].unseen === 1);
  c.calls.length = 0; for (let k = 0; k < 20; k++) { next.now.t += 10 * MIN; await next.service.tick(); }
  const again = restart(next); again.now.t += HOUR; await again.service.tick();
  check('…and then the chat is left alone, by the next launch and the other Macs too', c.calls.filter((x) => x === 'fetchReplies').length === 0);
  await write(again, { row: rows(again)[0].key, text: 'Still there?' }); again.now.t += HOUR; c.say('DU1', 'yes'); again.now.t += 6 * MIN; await again.service.tick();
  check('…until something is sent again', rows(again)[0].messages.length === 4);
  const t = mac(); await write(t, { target: OFFICE, text: 'Root' }); t.now.t += 20 * DAY; t.connector.say('C1', 'three weeks later', { thread: t.connector.said[0].id }); t.now.t += DAY + MIN; await t.service.tick();
  check('a thread quiet for weeks is still read by itself', rows(t)[0].unseen === 1);
}
{ // one chat that can't be read (review 5), a page opened offline (review 8)
  const m = mac(); const c = m.connector;
  await write(m, { target: PRIYA, text: 'DM' }); await write(m, { target: OFFICE, text: 'Channel' });
  const real = c.fetchReplies; let tries = 0; c.fetchReplies = async (w) => { if (w.scope === 'day' && ++tries) throw new M.ConnectorError('error', 'too long'); return real(w); };
  m.now.t += MIN; c.say('C1', 'here', { thread: c.said[1].id }); m.now.t += 6 * MIN; m.service.focus(rows(m).filter((r) => r.scope === 'day').map((r) => r.key)); await m.service.tick();
  check('one chat fails: the next one is read in the same round', tries === 1 && rows(m).find((r) => r.scope === 'thread').unseen === 1);
  for (let k = 0; k < 30; k++) { m.now.t += 15_000; await m.service.tick(); }
  check('…and the failing one is left for a while', tries <= 3, tries);
  const o = mac(); await write(o, { target: PRIYA, text: 'Hi' }); o.now.t += 3 * DAY; await o.service.tick();
  const p = restart(o); p.connector.down = new M.ConnectorError('offline', 'x'); p.service.focus(rows(p).map((r) => r.key)); await p.service.tick(); p.connector.down = null;
  for (let k = 0; k < 6; k++) { p.now.t += 15_000; await p.service.tick(); }
  check('a page opened offline fills in once back online', texts(rows(p)[0])[0] === 'Hi' && p.service.view().sources[0].problem === null);
}
{ // a long direct chat (review 6)
  const m = mac(); const c = m.connector; await write(m, { target: PRIYA, text: 'day 0' }); const key = rows(m)[0].key;
  for (let k = 1; k < 30; k++) { m.now.t += 2 * DAY; await write(m, { row: key, text: `day ${k}` }); c.say('DU1', `answer ${k}`); }
  const next = restart(m); const asked = []; const real = c.fetchReplies; c.fetchReplies = async (w) => { asked.push(w.sent.length); return real(w); };
  next.now.t += MIN; next.service.focus([key]); for (let k = 0; k < 8; k++) await next.service.tick();
  check('a long direct chat is read a few days at a time, all of it', Math.max(...asked) <= 8 && rows(next)[0].messages.length === 59 && texts(rows(next)[0]).every(Boolean) && rows(next)[0].messages.every((x) => !x.deleted), asked);
  asked.length = 0; next.now.t += 31_000; await next.service.tick();
  check('…and after that only the day still open', asked.join() === '1', asked);
}
{ // hostile or broken synced data
  const bad = M.emptyLww();
  const k = M.messageKey('slack', 'W1', 'C1', '5');
  bad.entries = {
    [k]: { c: 1, v: { dir: 'out', scope: 'thread', at: 5, link: 'javascript:alert(1)', row: k } }, [`r|${k}|intent`]: { c: 1, v: { id: 'office' } },
    'm|slack|W1|C1|7': { c: 1, v: { dir: 'out', scope: 'thread', at: 7, link: 'https://a.b', row: 'm|slack|W1|C1|missing' } }, 'm|junk': { c: 1, v: 3 }, 'x|': { c: 1, v: true },
    'm|slack|W1|C1|8': { c: 1, v: null }, 'm|slack|W1|C1|%E0%A4%A': { c: 1, v: { dir: 'in', scope: 'day', at: 1 } },
  };
  const r = M.connectorRows(M.indexRefs(bad));
  check('a broken or hostile entry is skipped, and only https links are kept', r.length === 1 && r[0].messages.length === 1 && r[0].messages[0].link === '', r);
}
{ // off
  const m = mac({ on: false });
  const calls = [m.service.saveDraft({ id: 'x', intentId: 'office', row: null, target: PRIYA, text: 'x' }).ok, (await m.service.send('x', { text: 'x', target: PRIYA, row: null })).ok,
    m.service.command({ type: 'stop', row: 'x' }).ok, (await m.service.targets()).ok, (await m.service.connect('slack', 'k')).ok];
  m.service.focus(['x']); await m.service.tick();
  check('off: nothing is asked, read or written, and the view is empty', calls.every((x) => !x) && m.connector.calls.length === 0 && m.disk.drafts === null && m.refWrites === 0 && JSON.stringify(m.service.view()) === JSON.stringify(M.CONNECTORS_OFF));
}
{ // off, with conversations and an unfinished send already here
  const m = mac(); await write(m, { target: OFFICE, text: 'Hi' });
  const d = { id: 'u', intentId: 'office', row: null, target: OFFICE, text: 'unsure' };
  m.service.saveDraft(d); m.connector.failNextSend(new M.ConnectorError('offline', 'x', { sent: 'unknown' })); await m.service.send('u', { text: 'unsure', target: OFFICE, row: null });
  const before = JSON.stringify(m.disk); m.on = false; m.connector.calls.length = 0;
  for (let k = 0; k < 4; k++) { m.now.t += HOUR; m.service.focus(['x', String(k)]); await m.service.tick(); }
  check('switched off later: the source is left alone, the files too', m.connector.calls.length === 0 && JSON.stringify(m.disk) === before, m.connector.calls);
}
{ // the rule itself, whatever a source hands over
  const m = mac(); await write(m, { target: OFFICE, text: 'Hi' });
  const loose = { source: 'slack', workspace: 'W1', chat: 'C1', at: m.now() + MIN, thread: null };
  check('a channel message outside the thread belongs to no row', M.rowForReply(M.indexRefs(m.disk.refs), loose) === null);
}
void JONAS;
{ // many messages in one afternoon (second review, 2)
  for (const n of [8, 9, 30]) {
    const m = mac(); await write(m, { target: PRIYA, text: 's0' }); const key = rows(m)[0].key; m.now.t += MIN; m.connector.say('DU1', 'r0');
    for (let k = 1; k < n; k++) { m.now.t += MIN; await write(m, { row: key, text: `s${k}` }); }
    const x = restart(m); x.connector.calls.length = 0; for (let k = 0; k < 40; k++) { x.now.t += 15_000; await x.service.tick(); }
    const reads = x.connector.calls.filter((c) => c === 'fetchReplies').length;
    check(`${n} sent in one direct chat: read every 5 minutes in the background, not every round`, reads >= 2 && reads <= 3, reads);
    x.service.focus([key]); await x.service.tick(); await x.service.tick();
    check('…all of it is there when opened, the first reply too', rows(x)[0].messages.length === n + 1 && texts(rows(x)[0]).every((t) => t !== null), texts(rows(x)[0]));
  }
  // …and busy chats never keep the others from being read
  const now = mac().now; const people = { P1: 'p1', P2: 'p2', P3: 'p3', P4: 'p4' }; const c = M.createFakeConnector({ clock: now, people }); const m = mac({ now, connector: c });
  await write(m, { target: OFFICE, text: 'root' }); const root = c.said[0].id;
  for (const id of Object.keys(people)) {
    const w = await write(m, { target: { source: 'slack', id, kind: 'person', name: people[id] }, text: 'a' });
    for (let d = 1; d < 14; d++) { now.t += 2 * DAY / 14; await write(m, { row: w.result.row, text: `a${d}` }); }
  }
  now.t += MIN; c.say('C1', 'ANSWER', { thread: root });
  const x = restart(m); for (let k = 0; k < 12; k++) { now.t += 15_000; await x.service.tick(); }
  check('several long chats with a backlog: a channel reply still comes in within minutes', rows(x).find((r) => r.scope === 'thread').messages.length === 2);
}
{ // a long conversation, opened right after a background read
  const m = mac(); await write(m, { target: PRIYA, text: 'day0' }); const key = rows(m)[0].key; m.now.t += 26 * HOUR; await m.service.tick(); m.now.t += HOUR; await write(m, { row: key, text: 'day1' }); m.now.t += DAY + 5 * MIN;
  const x = restart(m); await x.service.tick(); x.now.t += 10_000; x.service.focus([key]); await x.service.tick(); await x.service.tick();
  check('opened moments after a background read: the older days are read too', texts(rows(x)[0]).join() === 'day0,day1', texts(rows(x)[0]));
  x.connector.calls.length = 0; x.now.t += 5000; x.service.focus([]); x.service.focus([key]); await x.service.tick();
  check('…and flipping back to it at once asks nothing again', !x.connector.calls.includes('fetchReplies'));
}
{ // more than a few days: in parts, until all of it is there
  const m = mac(); await write(m, { target: PRIYA, text: 'd0' }); const key = rows(m)[0].key;
  for (let k = 1; k < 20; k++) { m.now.t += 2 * DAY; await write(m, { row: key, text: `d${k}` }); }
  const x = restart(m); const sizes = []; const f = x.connector.fetchReplies; x.connector.fetchReplies = (w) => { sizes.push(w.sent.length); return f(w); };
  x.service.focus([key]); for (let k = 0; k < 4; k++) { await x.service.tick(); x.now.t += 15_000; }
  check('20 separate days: at most 8 at a time, all there in three rounds', Math.max(...sizes) === 8 && texts(rows(x)[0]).every((t) => t !== null), sizes);
}
{ // the synced file can't be written for a moment while a long chat is read
  const m = mac(); await write(m, { target: PRIYA, text: 'd0' }); const key = rows(m)[0].key;
  for (let k = 1; k < 20; k++) { m.now.t += 2 * DAY; await write(m, { row: key, text: `d${k}` }); }
  m.now.t += 2 * DAY; for (let k = 0; k < 6; k++) { m.now.t += 6 * MIN; await m.service.tick(); }
  const x = restart(m); x.blocked = true; x.service.focus([key]); await x.service.tick(); x.connector.calls.length = 0; await x.service.tick();
  check('not filed: not asked again at once', !x.connector.calls.includes('fetchReplies'));
  x.blocked = false; for (let k = 0; k < 8; k++) { x.now.t += 15_000; await x.service.tick(); }
  check('…and all of it is there once the file can be written', texts(rows(x)[0]).every((t) => t !== null), texts(rows(x)[0]));
}
{ // an intent that was archived or deleted
  for (const gone of ['archived', 'deleted']) {
    const m = mac(); await write(m, { target: PRIYA, text: 'dm' }); await write(m, { target: OFFICE, text: 'root' }); m.now.t += MIN; m.connector.say('DU1', 'early'); m.now.t += 6 * MIN; await m.service.tick();
    if (gone === 'archived') m.archived.add('office'); else m.intents.delete('office');
    m.connector.say('DU1', 'late'); m.connector.say('C1', 'late too', { thread: m.connector.said[1].id }); m.connector.calls.length = 0; const w = m.refWrites;
    for (let k = 0; k < 30; k++) { m.now.t += HOUR; await m.service.tick(); }
    check(`${gone}: its conversations are not read in the background, and nothing is written`, !m.connector.calls.includes('fetchReplies') && m.refWrites === w, m.connector.calls);
    const x = restart(m); x.archived = m.archived; if (gone === 'deleted') x.intents.delete('office'); x.archived.add('office'); await readNow(x);
    check('…its page, open, still shows the words, and writes nothing', rows(x).every((r) => r.messages.every((y) => y.text !== null)) && rows(x).flatMap(texts).includes('early') && x.refWrites === 0, rows(x).map(texts));
    x.connector.calls.length = 0; for (let k = 0; k < 10; k++) { x.now.t += MIN; await x.service.tick(); }
    check('…and is not read over and over', !x.connector.calls.includes('fetchReplies'));
    x.service.focus([]); x.archived.clear(); x.intents.add('office'); for (let k = 0; k < 8; k++) { x.now.t += 6 * MIN; await x.service.tick(); }
    check('…back again: what was said meanwhile comes in', rows(x).flatMap(texts).includes('late') && rows(x).flatMap(texts).includes('late too'), rows(x).map(texts));
  }
  { // one person written to from two intents, the later one archived
    const m = mac(); await write(m, { target: PRIYA, text: 'from office' }); m.now.t += MIN; await write(m, { target: PRIYA, text: 'from hiring', intentId: 'hiring' }); m.archived.add('hiring');
    m.now.t += MIN; m.connector.say('DU1', 'answer'); m.now.t += 6 * MIN; const w = m.refWrites; await m.service.tick();
    check('a reply that belongs to an archived intent is not filed when the other one is read', m.connector.calls.includes('fetchReplies') && m.refWrites === w && !rows(m).flatMap(texts).includes('answer'), rows(m).map(texts));
    m.archived.clear(); m.now.t += 6 * MIN; await m.service.tick(); check('…it is once that one is back, under its own', texts(rows(m).find((r) => r.intentId === 'hiring')).includes('answer'));
  }
  { // archived while its chat is being read
    const m = mac(); await write(m, { target: PRIYA, text: 'hi' }); m.now.t += DAY + 3 * MIN; m.connector.say('DU1', 'in time', { at: m.now.t - 10 * MIN }); const w = m.refWrites;
    const f = m.connector.fetchReplies; m.connector.fetchReplies = async (x) => { const got = await f(x); m.archived.add('office'); return got; }; await m.service.tick();
    check('archived while its chat is being read: nothing is filed', m.refWrites === w); m.connector.fetchReplies = f;
    m.archived.clear(); m.now.t += 6 * MIN; await m.service.tick(); check('…and the day is not taken for read: back again, the reply comes in', texts(rows(m)[0]).includes('in time'), texts(rows(m)[0]));
  }
  const o = mac(); o.on = false; check('off: disconnecting is refused, the key stays', !o.service.disconnect('slack').ok && o.connector.hasKey());
}
{ // a chat that can't be read says so, it doesn't load for ever
  const m = mac(); await write(m, { target: OFFICE, text: 'x' }); const x = restart(m); const f = x.connector.fetchReplies; x.connector.fetchReplies = async () => { throw new M.ConnectorError('rejected', 'channel_not_found'); };
  await readNow(x); check('a refused chat: the row says why, the source is fine', rows(x)[0].problem === 'rejected' && x.service.view().sources[0].problem === null);
  x.connector.fetchReplies = f; x.now.t += 6 * MIN; await x.service.tick(); check('…until it can be read again', rows(x)[0].problem === null && texts(rows(x)[0])[0] === 'x');
  const w = restart(m); w.connector = m.connector; const ck = m.connector.check; m.connector.check = async () => ({ workspace: 'W2', workspaceName: '', userName: '', missing: [] }); await readNow(w); const calls = m.connector.calls.length; await readNow(w);
  check('connected to another workspace: says so, and reads and files nothing there', rows(w)[0].problem === 'not-connected' && texts(rows(w)[0])[0] === null && !m.connector.calls.slice(calls).includes('fetchReplies'));
  const r = w.service.saveDraft({ id: 'ws', intentId: 'office', row: rows(w)[0].key, target: null, text: 'no' }); const said = m.connector.said.length;
  check('…nor sends a reply there', r.ok && !(await w.service.send('ws', { text: 'no', target: null, row: rows(w)[0].key })).ok && m.connector.said.length === said); m.connector.check = ck;
}
done();
