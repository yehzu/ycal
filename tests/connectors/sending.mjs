// One press of Send is at most one message, and a draft is never lost.
//   npm run test:connectors
import { HOUR, M, MIN, OFFICE, PRIYA, checker, draft, mac, restart, rows, texts, write, readNow } from './harness.mjs';

const { check, done } = checker();
const E = (kind, o) => new M.ConnectorError(kind, kind, o);
const mine = (m) => m.connector.said.filter((x) => x.by === M.FAKE_ME);
const press = (m, d) => m.service.send(d.id, { text: d.text, target: d.target, row: d.row });
const drafts = (m) => m.service.view().drafts;

{ // pressing twice
  const m = mac(); const d = draft({ target: OFFICE, text: 'Once' });
  m.service.saveDraft(d);
  const two = await Promise.all([press(m, d), press(m, d)]);
  const third = await press(m, d);
  check('a double click, and a click after it went out, send one message', mine(m).length === 1 && two.every((r) => r.ok) && third.ok && third.row === two[0].row);
  check('the draft is gone and the row is filed under the intent', drafts(m).length === 0 && rows(m)[0].intentId === 'office' && texts(rows(m)[0])[0] === 'Once');
  m.service.saveDraft(d);
  check('an autosave that arrives late does not bring it back', drafts(m).length === 0);
  const again = await press(restart(m), d);
  check('…nor does pressing it again after a restart', mine(m).length === 1 && again.ok);
}
{ // looked over first
  const m = mac(); const d = draft({ target: OFFICE, text: 'v1' });
  m.service.saveDraft(d); m.service.saveDraft({ ...d, text: 'v2' });
  check('a text other than the one looked over is not sent', !(await press(m, d)).ok && mine(m).length === 0);
  m.service.saveDraft({ ...d, target: PRIYA });
  check('…nor to anybody else', !(await press(m, d)).ok && mine(m).length === 0);
}
{ // on disk before it goes
  const m = mac(); const d = draft({ target: OFFICE });
  m.service.saveDraft(d);
  let onDisk = null; const send = m.connector.send;
  m.connector.send = async (...a) => { onDisk = JSON.parse(m.disk.drafts).drafts[0].state; return send(...a); };
  await press(m, d);
  check('it is on disk as "sending" before the source is asked', onDisk === 'sending');
  const f = mac(); const d2 = draft({ target: OFFICE }); f.service.saveDraft(d2); f.draftsFail = true;
  check('it is not sent when that can\'t be written', !(await press(f, d2)).ok && mine(f).length === 0);
}
{ // clearly refused
  for (const [kind, o] of [['auth'], ['scope', { needed: ['chat:write'] }], ['rate', { retryAfterMs: 30_000 }], ['rejected'], ['offline']]) {
    const m = mac(); const d = draft({ target: OFFICE, text: 'Keep me' });
    m.service.saveDraft(d); m.connector.failNextSend(E(kind, o));
    const r = await press(m, d);
    const v = drafts(restart(m))[0];
    check(`${kind}: not sent, the draft stays (after a restart too) and says why`, !r.ok && mine(m).length === 0 && v.text === 'Keep me' && v.state === 'not-sent' && v.problem.kind === kind
      && (kind !== 'scope' || v.problem.needed[0] === 'chat:write') && (kind !== 'rate' || v.problem.retryAt === m.now() + 30_000), v);
    const again = await press(m, d);
    check(`${kind}: sending it again by hand works, once`, again.ok && mine(m).length === 1);
  }
}
{ // no answer, but it went out
  const m = mac(); const d = draft({ target: OFFICE, text: 'Did it?' });
  m.service.saveDraft(d); m.connector.failNextSend(E('offline', { sent: 'unknown' }), true);
  const r = await press(m, d);
  check('no answer, but it went out: found at the source, not sent again', r.ok && mine(m).length === 1 && drafts(m).length === 0 && rows(m).length === 1);
}
{ // no answer, and the source can't be asked either
  const m = mac(); const d = draft({ target: OFFICE, text: 'Did it?' });
  m.service.saveDraft(d); m.connector.failNextSend(E('offline', { sent: 'unknown' }), true);
  const find = m.connector.findSent; m.connector.findSent = async () => { throw E('offline'); };
  await press(m, d);
  check('can\'t tell: it says it is checking', drafts(m)[0].state === 'checking');
  await press(m, d); m.now.t += 2 * MIN; await m.service.tick();
  check('…and never sends by itself, nor when pressed', mine(m).length === 1 && drafts(m)[0].state === 'checking');
  m.connector.findSent = find; m.now.t += 2 * MIN; await m.service.tick();
  check('…and finds it once the source answers', drafts(m).length === 0 && rows(m).length === 1 && mine(m).length === 1);
}
{ // no answer, and it did not go out
  const m = mac(); const d = draft({ target: OFFICE, text: 'Lost' });
  m.service.saveDraft(d); m.connector.failNextSend(E('offline', { sent: 'unknown' }));
  await press(m, d);
  check('not there yet is not "not sent": it may be on its way', drafts(m)[0].state === 'checking');
  m.now.t += 2 * MIN; await m.service.tick();
  check('…after a minute it is, and the text is still here', drafts(m)[0].state === 'not-sent' && drafts(m)[0].problem.kind === 'not-found' && drafts(m)[0].text === 'Lost' && mine(m).length === 0);
}
{ // yCal quits in the middle
  for (const landed of [true, false]) {
    const m = mac(); const d = draft({ target: PRIYA, text: 'Quit' });
    m.service.saveDraft(d);
    m.connector.send = () => new Promise(() => {});
    void press(m, d); await new Promise((r) => setTimeout(r, 5));
    if (landed) { m.now.t += 500; m.connector.say('DU1', 'Quit', { by: M.FAKE_ME }); }
    const next = restart(m); let asked = 0; m.connector.send = async () => { asked++; throw E('error'); };
    m.now.t += 2 * MIN; await next.service.tick(); const first = drafts(next)[0]?.state; m.now.t += 2 * MIN; await next.service.tick();
    if (!landed) check('quit while sending: the first look after the restart is not enough to say "not sent"', first === 'checking', first);
    check(`quit while sending, it ${landed ? 'had gone out: filed after the restart' : 'had not: says so after the restart'}; never sent again`,
      asked === 0 && (landed ? drafts(next).length === 0 && rows(next).length === 1 : drafts(next)[0].state === 'not-sent'), drafts(next));
  }
}
{ // an old message with the same words is not taken for this one
  const m = mac(); await write(m, { target: OFFICE, text: 'Ping' });
  m.now.t += 30_000; const d = draft({ target: OFFICE, text: 'Ping' });
  m.service.saveDraft(d); m.connector.failNextSend(E('error', { sent: 'unknown' })); await press(m, d);
  m.now.t += 2 * MIN; await m.service.tick();
  check('the same words sent just before are not taken for this one', drafts(m)[0]?.state === 'not-sent' && rows(m).length === 1);
}
{ // sent, but the synced file or the draft can't be written
  const m = mac(); const d = draft({ target: OFFICE, text: 'Filed late' });
  m.service.saveDraft(d); m.blocked = true;
  check('sent while the synced file is unreadable', (await press(m, d)).ok && rows(m).length === 0 && drafts(m).length === 0);
  const next = restart(m); next.blocked = false; await next.service.tick();
  check('…it is filed later, after a restart too', rows(next).length === 1 && mine(m).length === 1 && next.disk.drafts.includes('"drafts":[]'));
  const f = mac(); const d2 = draft({ target: OFFICE, text: 'Not cleared' }); f.service.saveDraft(d2);
  const send = f.connector.send; f.connector.send = async (...a) => { const r = await send(...a); f.draftsFail = true; return r; };
  await press(f, d2);
  const g = restart(f); g.now.t += 5 * MIN; await g.service.tick();
  check('a sent draft that could not be cleared is never called "not sent"', drafts(g).length === 0 && mine(f).length === 1, drafts(g));
}
for (const bothFail of [false, true]) { // sent, and the first write of the synced file fails: in memory is not filed
  const name = bothFail ? 'refs and draft state not written' : 'refs not written';
  const m = mac(); const d = draft({ target: OFFICE, text: 'Only in memory' }); m.service.saveDraft(d); m.refsFail = true;
  const send = m.connector.send; m.connector.send = async (...a) => { const r = await send(...a); m.draftsFail = bothFail; return r; };
  await press(m, d); m.draftsFail = false; m.now.t += 5 * MIN; await m.service.tick(); await m.service.tick();
  const lost = restart(m); await lost.service.tick(); lost.now.t += 5 * MIN; await lost.service.tick();
  check(`${name}: the draft stays until they are, a quit loses nothing`, rows(lost).length === 1 && mine(m).length === 1, rows(lost));
  const k = mac(); const d2 = draft({ target: OFFICE, text: 'Written later' }); k.service.saveDraft(d2); k.refsFail = true;
  const send2 = k.connector.send; k.connector.send = async (...a) => { const r = await send2(...a); k.draftsFail = bothFail; return r; };
  await press(k, d2); k.draftsFail = false; k.refsFail = false; k.now.t += 5 * MIN;
  let body = k.disk.drafts, early = false; // cleared before the ref was on disk?
  Object.defineProperty(k.disk, 'drafts', { get: () => body, set: (b) => { if (b.includes('"drafts":[]') && !Object.keys(k.disk.refs.entries).length) early = true; body = b; } });
  await k.service.tick();
  check(`${name}: once it can be, the next round writes them, then clears the draft`, !early && rows(restart(k)).length === 1 && k.disk.drafts.includes('"drafts":[]') && mine(k).length === 1);
}
{ // replies
  const m = mac(); await write(m, { target: OFFICE, text: 'Root' });
  const key = rows(m)[0].key; m.now.t += MIN;
  await write(m, { row: key, text: 'Follow-up' });
  check('channel: a reply goes into the thread', m.connector.said[1].thread === m.connector.said[0].id && rows(m)[0].messages.length === 2);
  const d = draft({ row: key, text: 'Too late' }); m.service.saveDraft(d); m.service.command({ type: 'unfile', row: key });
  check('a reply to a conversation taken off meanwhile is not sent', !(await press(m, d)).ok && mine(m).length === 2 && drafts(m)[0].text === 'Too late');
  const gone = draft({ target: OFFICE, intentId: 'deleted' }); m.service.saveDraft(gone);
  check('nor a message for an intent that is gone', !(await press(m, gone)).ok && mine(m).length === 2);
  const long = draft({ target: OFFICE, text: 'x'.repeat(m.connector.maxLength + 1) }); m.service.saveDraft(long);
  const tooLong = await press(m, long);
  check('nor one the source would split', !tooLong.ok && /longer than 4000/.test(tooLong.error) && mine(m).length === 2, tooLong);
}
{ // drafts
  const m = mac(); m.service.saveDraft(draft({ target: PRIYA, text: 'half a sen' }));
  check('a draft is there after a restart', drafts(restart(m))[0].text === 'half a sen');
  const b = mac(); b.disk.drafts = '{"drafts":[{"text":"SECRET'; const errs = []; const ce = console.error; console.error = (...a) => errs.push(a.join(' '));
  const v = b.service.view(); console.error = ce;
  check('a broken drafts file is put aside, not written over, and not quoted', b.disk.aside === 1 && v.drafts.length === 0 && !errs.join().includes('SECRET'));
  const d = draft({ target: OFFICE, text: 'stuck' }); const s = mac(); s.service.saveDraft(d); s.connector.failNextSend(E('error', { sent: 'unknown' })); await press(s, d);
  check('one it can\'t settle can be let go', s.service.discardDraft(d.id).ok && drafts(s).length === 0);
}
{ // connecting
  const m = mac({ connector: M.createFakeConnector({ connected: false }) });
  const d = draft({ target: OFFICE, text: 'No key' }); m.service.saveDraft(d); const r = await press(m, d);
  check('no key on this Mac: not sent, draft kept, says so', !r.ok && r.draft.problem.kind === 'not-connected' && drafts(m).length === 1);
  check('connect, then it can be sent', (await m.service.connect('slack', 'k')).ok && (await press(m, d)).ok);
  const bad = mac({ connector: M.createFakeConnector({ connected: false }) }); bad.connector.check = async () => { throw E('auth'); };
  check('a key the source refuses is not kept', !(await bad.service.connect('slack', 'k')).ok && !bad.connector.hasKey());
  const a = mac(); await write(a, { target: OFFICE }); a.connector.down = E('auth'); await readNow(a);
  a.connector.calls.length = 0; for (let k = 0; k < 5; k++) { a.now.t += HOUR; await a.service.tick(); }
  check('a refused key is shown, and tried once an hour at most', a.service.view().sources[0].problem === 'auth' && a.connector.calls.length <= 5, a.connector.calls);
  a.connector.down = null; await write(a, { target: OFFICE, text: 'works again' }); a.connector.calls.length = 0; a.now.t += 6 * MIN; await a.service.tick();
  check('…and once it works again, replies are read again (review 3)', a.service.view().sources[0].problem === null && a.connector.calls.includes('fetchReplies'));
  // what the old key ran into is not the new one's
  const b = mac(); await write(b, { target: OFFICE }); let fail; b.connector.fetchReplies = () => new Promise((_r, j) => { fail = () => j(E('auth')); });
  b.now.t += 6 * MIN; const round = b.service.tick(); await new Promise((r) => setTimeout(r, 5)); await b.service.connect('slack', 'new key'); fail(); await round;
  check('…nor does a late refusal of the old key count for a new one', b.service.view().sources[0].problem === null);
}
{ // the draft while it is being sent (review 4, 10, 11)
  const m = mac(); const d = draft({ target: PRIYA, text: 'v1' }); m.service.saveDraft(d);
  let go; const openChat = m.connector.open; m.connector.open = async (t) => { await new Promise((r) => { go = r; }); return openChat(t); };
  const p = press(m, d); await new Promise((r) => setTimeout(r, 5));
  check('typing on while it is being sent is refused, not silently dropped', !m.service.saveDraft({ ...d, text: 'v2' }).ok);
  m.on = false; go(); const r = await p; m.on = true;
  check('switched off before it went out: it doesn\'t', !r.ok && mine(m).length === 0 && drafts(m)[0].text === 'v1' && drafts(m)[0].state === 'draft');
  const g = mac(); const d2 = draft({ target: OFFICE, text: 'bye' }); g.service.saveDraft(d2); g.connector.failNextSend(E('error', { sent: 'unknown' })); await press(g, d2);
  g.connector.findSent = async () => { g.service.discardDraft(d2.id); return null; }; g.now.t += 2 * MIN; await g.service.tick();
  check('a draft let go while it was being looked for stays gone', drafts(g).length === 0 && g.service.view().drafts.length === 0);
}
{ // the same words twice (review 12)
  const m = mac(); m.connector.say('C1', 'OK', { by: M.FAKE_ME }); m.now.t += 30_000;
  const d = draft({ target: OFFICE, text: 'OK' }); m.service.saveDraft(d); m.connector.failNextSend(E('error', { sent: 'unknown' })); await press(m, d); m.now.t += 2 * MIN; await m.service.tick();
  check('the same words typed at the source just before are not taken for it', drafts(m)[0]?.state === 'not-sent');
  const t = mac(); const x = draft({ target: OFFICE, text: 'Hi' }), y = draft({ target: OFFICE, text: 'Hi' }); t.service.saveDraft(x); t.service.saveDraft(y);
  t.connector.failNextSend(E('error', { sent: 'unknown' }), true); const a = press(t, x); t.connector.failNextSend(E('error', { sent: 'unknown' })); const b = press(t, y); await Promise.all([a, b]); t.now.t += 2 * MIN; await t.service.tick(); await t.service.tick();
  const z = mac(); const v = draft({ target: OFFICE, text: 'Hi' }), w = draft({ target: OFFICE, text: 'Hi' }); z.service.saveDraft(v); z.service.saveDraft(w);
  z.connector.send = async () => { throw E('error', { sent: 'unknown' }); }; const only = { id: z.connector.say('C1', 'Hi', { by: M.FAKE_ME }), at: z.now(), thread: null, by: M.FAKE_ME, link: 'https://x' };
  z.connector.findSent = async () => { await new Promise((r) => setTimeout(r, 5)); return only; };
  const both = await Promise.all([press(z, v), press(z, w)]);
  check('…found by both at the same moment: it is one of them, not both', both.filter((r) => r.ok).length === 1 && drafts(z).length === 1);
  check('two drafts with the same words, one went out: one filed, one "not sent"', rows(t).length === 1 && drafts(t).length === 1 && drafts(t)[0].state === 'not-sent', [rows(t).length, drafts(t)]);
}
{ // minor ones from the review
  const m = mac(); check('a very long paste is refused, never cut', !m.service.saveDraft(draft({ target: OFFICE, text: 'x'.repeat(100_001) })).ok && m.service.saveDraft(draft({ target: OFFICE, text: 'x'.repeat(20_000) })).ok && drafts(m)[0].text.length === 20_000);
  const f = mac(); const d = draft({ target: OFFICE, text: 'Hi' }); f.service.saveDraft(d); const send = f.connector.send; f.connector.send = async (...a) => { const r = await send(...a); return r; };
  f.blocked = true; await press(f, d); f.blocked = false; const w = f.disk.drafts; await f.service.tick(); const key = rows(f)[0].key; f.service.command({ type: 'unfile', row: key }); f.disk.drafts = w;
  const next = restart(f); await next.service.tick(); await next.service.tick();
  check('a sent draft that comes back does not put its row back', rows(next).length === 0 && drafts(next).length === 0);
  const k = mac({ connector: M.createFakeConnector() }); k.connector.check = async (key) => { if (key) throw E('auth'); return { workspace: 'W1', workspaceName: '', userName: '', missing: [] }; };
  check('a mistyped key does not cost the one that works', !(await k.service.connect('slack', 'typo')).ok && k.connector.hasKey());
}
{ // a box still open on a draft that went out (second review, 1)
  const m = mac(); const d = draft({ target: PRIYA, text: 'first' }); m.service.saveDraft(d);
  m.connector.failNextSend(E('offline', { sent: 'unknown' }), true);
  const find = m.connector.findSent; m.connector.findSent = async () => { throw E('offline'); }; await press(m, d); m.connector.findSent = find;
  m.now.t += 2 * MIN; await m.service.tick();
  check('found later: the view says which draft went out, and where', m.service.view().sent[d.id] === rows(m)[0].key);
  const other = { ...d, text: 'something else' };
  check('other words under a used-up draft are neither "saved" nor "sent"', !m.service.saveDraft(other).ok && !(await press(m, other)).ok && mine(m).length === 1);
  check('…the same words are, and an emptied box is no error', m.service.saveDraft(d).ok && (await press(m, d)).ok && m.service.saveDraft({ ...d, text: '' }).ok && mine(m).length === 1);
}
{ // quit while sending, and this Mac can't look for it any more (second review, 3)
  for (const [name, broke] of [['no key', (m) => m.connector.setKey(null)], ['the chat is gone', (m) => { m.connector.findSent = async () => { throw E('rejected'); }; }],
    ['another workspace', (m) => { m.connector.check = async () => ({ workspace: 'W2', workspaceName: '', userName: '', missing: [] }); }],
    ['another person in the same workspace', (m) => { m.connector.check = async () => ({ workspace: 'W1', workspaceName: '', user: 'U9', userName: '', missing: [] }); m.connector.findSent = async () => null; }]]) {
    const m = mac(); const d = draft({ target: PRIYA, text: 'Quit' }); m.service.saveDraft(d); m.connector.send = () => new Promise(() => {}); void press(m, d); await new Promise((r) => setTimeout(r, 5));
    check(`${name}: while it is being sent it can't be let go`, drafts(m)[0].state === 'sending' && !m.service.discardDraft(d.id).ok);
    const n = restart(m); broke(n); for (let k = 0; k < 3; k++) { n.now.t += HOUR; await n.service.tick(); }
    check('…after a restart it says it is checking, and can be let go', drafts(n)[0].state === 'checking' && drafts(n)[0].text === 'Quit' && n.service.discardDraft(d.id).ok && drafts(n).length === 0, drafts(n));
  }
}
{ // it turns up late (verification of #58)
  const late = async (m, d, o = {}) => { // the request is lost to us, and arrives when `arrive` is called
    m.service.saveDraft(d); const send = m.connector.send; m.connector.send = async () => { m.now.t += o.took ?? 15_000; throw E('offline', { sent: 'unknown' }); };
    await press(m, d); m.connector.send = send; return () => m.connector.say('C1', d.text, { by: M.FAKE_ME });
  };
  const wait = async (m, ms) => { for (let t = 0; t < ms; t += 15_000) { m.now.t += 15_000; await m.service.tick(); } };
  const s = mac(); const d1 = draft({ target: OFFICE, text: 'Lid closed' }); const arrive1 = await late(s, d1, { took: 5 * MIN });
  check('the Mac slept while it went out: not "not sent" on waking', drafts(s)[0].state === 'checking'); s.now.t += 2000; arrive1(); await wait(s, 75_000);
  check('…it is found, once', drafts(s).length === 0 && rows(s).length === 1 && (await press(s, d1)).ok && mine(s).length === 1);
  const m = mac(); const d = draft({ target: OFFICE, text: 'Late one' }); const arrive = await late(m, d); await wait(m, 75_000);
  check('gone for a minute: "not sent"', drafts(m)[0].state === 'not-sent'); arrive(); await wait(m, 15_000);
  const x = restart(m); const r = await press(x, d);
  check('…it arrives after all, and Send is pressed again (after a restart too): found, not sent again', r.ok && mine(x).length === 1 && rows(x).length === 1 && drafts(x).length === 0, [r, mine(x).length]);
  const n = mac(); const e = draft({ target: OFFICE, text: 'Never came' }); await late(n, e); await wait(n, 75_000);
  const find = n.connector.findSent; n.connector.findSent = async () => { throw E('offline'); }; const no = await press(n, e);
  check('Send again while it can\'t be looked for: nothing goes out, the draft stays', !no.ok && mine(n).length === 0 && drafts(n)[0].text === 'Never came' && drafts(n)[0].state === 'not-sent', no);
  n.connector.findSent = find; check('…and once it can, it goes out, once', (await press(n, e)).ok && mine(n).length === 1 && drafts(n).length === 0);
  // changed before sending again
  const c = mac(); const v1 = draft({ target: OFFICE, text: 'At nine' }); const arriveC = await late(c, v1); await wait(c, 75_000); const v2 = { ...v1, text: 'At ten' }; c.service.saveDraft(v2); arriveC(); c.now.t += 5000;
  const q = await press(c, v2);
  check('changed, and the first version had arrived: it is filed, the new one waits for another press', !q.ok && mine(c).length === 1 && texts(rows(c)[0])[0] === 'At nine' && drafts(c)[0].text === 'At ten' && drafts(c)[0].state === 'draft' && !drafts(c)[0].problem, q);
  check('…which sends it', (await press(c, v2)).ok && mine(c).map((y) => y.text).join() === 'At nine,At ten' && drafts(c).length === 0);
  // sent again, lost again, and the first one arrives
  const g = mac(); const w = draft({ target: OFFICE, text: 'Twice lost' }); const arriveG = await late(g, w); await wait(g, 75_000); await late(g, w); arriveG(); await wait(g, 75_000);
  check('lost twice, one arrives: filed', drafts(g).length === 0 && rows(g).length === 1 && mine(g).length === 1);
  // the same words by hand, much later
  const h = mac(); const o = draft({ target: OFFICE, text: 'OK' }); await late(h, o); await wait(h, 75_000); h.now.t += HOUR; h.connector.say('C1', 'OK', { by: M.FAKE_ME });
  check('the same words typed in Slack an hour later are not taken for it', (await press(h, o)).ok && mine(h).length === 2);
}
{ // switched off while one is being looked for (automated review)
  for (const landed of [true, false]) {
    const m = mac(); const d = draft({ target: OFFICE, text: 'Looking' }); m.service.saveDraft(d); m.connector.failNextSend(E('error', { sent: 'unknown' }), landed);
    const find = m.connector.findSent; m.connector.findSent = async () => { throw E('error'); }; await press(m, d); m.now.t += 2 * MIN;
    m.connector.findSent = async (...a) => { const r = await find(...a); m.on = false; return r; }; const disk = m.disk.drafts, w = m.refWrites; await m.service.tick();
    check(`switched off while ${landed ? 'a sent' : 'an unsent'} message is being looked for: nothing is written`, m.disk.drafts === disk && m.refWrites === w);
    m.on = true; m.connector.findSent = find; m.now.t += 2 * MIN; await m.service.tick(); m.now.t += 2 * MIN; await m.service.tick();
    check('…on again: it goes on from there', landed ? drafts(m).length === 0 && rows(m).length === 1 : drafts(m)[0].state === 'not-sent', drafts(m));
  }
}
{ // the account stays while a message is being sent or checked
  const as = (workspace, user) => async () => ({ workspace, workspaceName: '', user, userName: user, missing: [] });
  const lost = async (o = {}) => { // sent, the answer lost, and Slack can't be asked yet
    const m = mac(); const d = draft({ target: OFFICE, text: 'As me', ...o }); m.service.saveDraft(d); m.connector.failNextSend(E('error', { sent: 'unknown' }), true);
    const find = m.connector.findSent; m.connector.findSent = async () => { throw E('error'); }; await press(m, d); m.connector.findSent = find; return { m, d };
  };
  const key = (m) => { let k = 'mine'; const set = m.connector.setKey; m.connector.setKey = (x) => { k = x; set(x); }; return () => k; };
  for (const [name, theirs] of [['another workspace', as('W2', 'U0ME')], ['another person in the same workspace', as('W1', 'U9')]]) {
    const { m, d } = await lost(); const now = key(m), mine_ = m.connector.check; m.connector.check = theirs;
    const r = await m.service.connect('slack', 'theirs');
    check(`${name}, while a message is being checked: refused, and the key stays`, !r.ok && r.error === 'pending' && now() === 'mine' && m.service.disconnect('slack').error === 'pending' && m.connector.hasKey(), r);
    m.connector.check = mine_; m.now.t += 2 * MIN; await m.service.tick();
    check('…it is found, and then the account can change', drafts(m).length === 0 && rows(m).length === 1 && (m.connector.check = theirs, (await m.service.connect('slack', 'theirs')).ok) && now() === 'theirs' && m.service.disconnect('slack').ok);
    const g = await lost(); g.m.connector.check = theirs; g.m.service.discardDraft(g.d.id); check('…or once it is let go', (await g.m.service.connect('slack', 'theirs')).ok);
  }
  { const { m } = await lost(); const now = key(m), find = m.connector.findSent; m.connector.findSent = async (...x) => { if (now() === 'mine') throw E('auth'); return find(...x); };
    m.now.t += 2 * MIN; await m.service.tick(); const stuck = drafts(m)[0]?.state; const r = await m.service.connect('slack', 'renewed'); m.now.t += 2 * MIN; await m.service.tick();
    check('a dead key is replaced by a new one of the same account: allowed, and the check ends', stuck === 'checking' && r.ok && now() === 'renewed' && drafts(m).length === 0 && mine(m).length === 1); }
  { const { m } = await lost(); const now = key(m), ok = m.connector.check; m.connector.check = async (k) => { if (k !== undefined) throw E('offline'); return ok(); };
    const r = await m.service.connect('slack', 'whose'); check('offline, nobody can say whose key it is: not kept', !r.ok && r.error === 'pending-unchecked' && now() === 'mine'); }
  { const { m } = await lost({ intentId: 'hiring' }); m.intents.delete('hiring'); m.connector.check = as('W2', 'U9');
    check('a message no page shows any more does not keep the account for good', (await m.service.connect('slack', 'theirs')).ok); m.connector.findSent = async () => null;
    for (let k = 0; k < 5; k++) { m.now.t += HOUR; await m.service.tick(); } check('…and the other account never calls it "not sent"', drafts(m)[0].state === 'checking'); }
  // while it is being prepared or on its way
  for (const what of ['open', 'send']) {
    const m = mac(); const d = draft({ target: PRIYA, text: 'On its way' }); m.service.saveDraft(d); await m.service.targets(); const real = m.connector[what], ok = m.connector.check; let r, off;
    m.connector[what] = async (...a) => { m.connector.check = as('W2', 'U9'); r = await m.service.connect('slack', 'theirs'); off = m.service.disconnect('slack'); m.connector.check = ok; return real(...a); };
    const sent = await press(m, d); check(`another account during ${what}: refused, and it goes out as you, once`, r.error === 'pending' && off.error === 'pending' && sent.ok && mine(m).length === 1 && rows(m)[0].key.includes('|W1|'), [r, off, sent]);
  }
  const n = mac(); const e = draft({ target: PRIYA, text: 'Prepared' }); n.service.saveDraft(e); await n.service.targets(); const open = n.connector.open;
  n.connector.open = async (t) => { n.connector.open = open; await n.service.connect('slack', 'renewed'); return open(t); }; const r = await press(n, e);
  check('a new key of the same account while it is being prepared: it does not go out, the draft stays', !r.ok && mine(n).length === 0 && drafts(n)[0].text === 'Prepared' && drafts(n)[0].state === 'draft', r);
  check('…and can be sent again, once', (await press(n, e)).ok && mine(n).length === 1);
}
{ // a wait that is over is not shown for ever
  const m = mac(); const list = m.connector.targets; m.connector.targets = async () => { throw E('rate', { retryAfterMs: 1000 }); }; await m.service.targets();
  check('asked to wait: says so', m.service.view().sources[0].problem === 'rate');
  m.connector.targets = list; m.now.t += MIN; await m.service.targets();
  check('…and no longer once it answers', m.service.view().sources[0].problem === null);
}
done();
