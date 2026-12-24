// Replying to invites and creating events: the real src/main/calendarWrite.ts
// and calendar.ts (and googleapis) against a fake Google that can be written to.
//
//   npm run test:calendar-write
//
// The ways of being wrong: something written with the setting off; a reply
// shown as sent that never was; an invitation sent twice; an answer that
// changes other guests or dates that were not asked about.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { ROOT, TIMEOUT_MS, clock, launch, newMac, sleep } from '../offline/backend.mjs';
import { HOME, SCOPE, WORK, buildWriter, writableGoogle } from './google.mjs';

let pass = 0;
let fail = 0;
const truthy = (name, cond, detail = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `\n       ${detail}`}`);
};
const check = (name, got, want) => truthy(name, JSON.stringify(got) === JSON.stringify(want), `got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
console.error = () => {}; console.warn = () => {};

const bundle = await buildWriter();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const T0 = Math.floor(NOW / DAY) * DAY + 30 * HOUR;
const RANGE = { timeMin: new Date(NOW - 60 * DAY).toISOString(), timeMax: new Date(NOW + 90 * DAY).toISOString(), force: true };
const all = [];
const answers = (G, n) => Array.from({ length: n }, (_, k) => G.mine(`s_${k}`).responseStatus[0]).join('');
/** Its own Google and Mac each time. */
async function world(o = {}) {
  const G = await writableGoogle();
  all.push(G);
  const main = await launch({ ...newMac(G.base), write: { enabled: true }, scopes: () => [SCOPE], ...o }, bundle);
  await main.listEvents(RANGE, { keep: 'events' });
  G.requests.length = 0;
  const reply = (eventId, answer, note) => main.replyToInvite({ accountId: 'work-acct', eventId, answer, note });
  const create = (more = {}) => main.createCalendarEvent({ requestId: 'r1', accountId: 'work-acct', calendarId: WORK, title: 'Planning', start: new Date(T0).toISOString(), end: new Date(T0 + HOUR).toISOString(), timeZone: 'Asia/Taipei', guests: ['ann@example.com', 'Bob@Example.com'], ...more });
  const shown = async (id, opts = RANGE) => (await main.listEvents(opts, { keep: 'events' })).events.find((e) => e.id === id);
  return { G, main, reply, create, shown };
}

// ── off ─────────────────────────────────────────────────────────────────
for (const [name, write] of [['never set', undefined], ['off', { enabled: false }]]) {
  const { G, reply, create, main } = await world({ write });
  G.invite('a', 'Review', T0);
  G.requests.length = 0;
  const r = [await reply('a', 'accepted'), await reply('s_0', 'accepted'), await create()];
  check(`setting ${name}: refused`, r.map((x) => [x.ok, x.reason]), Array(3).fill([false, 'off']));
  check(`setting ${name}: not one request`, G.requests.length + G.writes.length, 0);
  check(`setting ${name}: status`, await main.calendarWriteStatus(), { enabled: false, accounts: {} });
}
{
  // What a sign-in asks Google for, against the released version's list.
  const out = path.join(ROOT, `node_modules/.cache/ycal-auth-${process.pid}.mjs`);
  const stub = { electron: 'export const shell = {}; export const app = {};', './tokenStore': 'export const upsertAccount = 0;', './config': 'export const loadOAuthConfig = 0;' };
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/main/auth.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, external: ['googleapis'], alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [{ name: 's', setup(b) { b.onResolve({ filter: /.*/ }, (a) => (a.path in stub ? { path: a.path, namespace: 's' } : undefined)); b.onLoad({ filter: /.*/, namespace: 's' }, (a) => ({ contents: stub[a.path] })); } }],
  });
  const { scopesToAsk } = await import(pathToFileURL(out).href);
  fs.rmSync(out);
  const old = execFileSync('git', ['show', 'v0.8.80:src/main/auth.ts'], { cwd: ROOT, encoding: 'utf8' });
  const drive = execFileSync('git', ['show', 'v0.8.80:src/shared/meetImport.ts'], { cwd: ROOT, encoding: 'utf8' }).match(/DRIVE_READONLY_SCOPE = '([^']+)'/)[1];
  const block = old.slice(old.indexOf('const SCOPES = ['), old.indexOf('];')).replace(/\/\/.*$/gm, (m) => (m.startsWith('//www') ? m : ''));
  const was = [...block.matchAll(/'([^']+)'|DRIVE_READONLY_SCOPE/g)].map((m) => m[1] ?? drive);
  check('setting off: a sign-in asks for exactly what 0.8.80 did', scopesToAsk(false), was);
  check('setting on: one permission more', scopesToAsk(true), [...was, SCOPE]);
}

// ── replying to one event ───────────────────────────────────────────────
{
  const { G, reply, shown } = await world();
  G.invite('a', 'Review', T0);
  G.invite('b', 'Other', T0 + HOUR);
  const r = await reply('a', 'tentative', '  Might be late ');
  check('reply: answers with the event as Google has it', [r.ok, r.events?.map((e) => [e.id, e.rsvp, e.calendarId])], [true, [['a', 'tentative', WORK]]]);
  check('reply: kept at Google, with the note', G.mine('a'), { email: WORK, self: true, responseStatus: 'tentative', comment: 'Might be late' });
  check('reply: sent as one guest’s own answer', G.writes, [{ method: 'PATCH', calendarId: 'primary', eventId: 'a', sendUpdates: 'all', body: { attendeesOmitted: true, attendees: [{ email: WORK, responseStatus: 'tentative', comment: 'Might be late' }] } }]);
  check('reply: the other guests are as they were', G.data.events.find((e) => e.id === 'a').attendees.filter((a) => !a.self).map((a) => [a.email, a.responseStatus, a.comment ?? '']), [['ann@example.com', 'accepted', ''], ['bob@example.com', 'tentative', 'maybe late']]);
  check('reply: read back the same', (await shown('a')).rsvp, 'tentative');
  check('reply: another event is untouched', G.mine('b').responseStatus, 'needsAction');
  check('reply: changed again', [(await reply('a', 'declined')).ok, G.mine('a').responseStatus], [true, 'declined']);
}
for (const [name, rule, want, sent] of [
  ['Google refuses', (q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbiddenForNonOrganizer' } : 'ok'), 'refused', 0],
  ['the sign-in may not write', (q) => (q.method === 'PATCH' ? { status: 403, reason: 'insufficientPermissions' } : 'ok'), 'permission', 0],
  ['the sign-in has expired', (q) => (q.method === 'PATCH' ? 401 : 'ok'), 'permission', 0],
  ['Google has a problem', (q) => (q.method === 'PATCH' ? 503 : 'ok'), 'unknown', 0],
  ['no answer', (q) => (q.method === 'PATCH' ? 'hang' : 'ok'), 'unknown', 0],
  ['no network', () => 'reset', 'offline', 0],
  ['Google says yes and keeps the old answer', (q) => (q.method === 'PATCH' ? { ignore: true } : 'ok'), 'refused', 1],
]) {
  const { G, reply, shown } = await world();
  G.invite('a', 'Review', T0);
  G.set(rule);
  const r = await reply('a', 'accepted');
  G.set('ok');
  check(`${name}: said, not shown as replied`, [r.ok, r.reason, !!r.message, (await shown('a')).rsvp, G.writes.length], [false, want, true, 'needsAction', sent]);
}
{
  const { G, reply } = await world({ scopes: () => ['openid'] });
  G.invite('a', 'Review', T0);
  G.requests.length = 0;
  const r = await reply('a', 'accepted');
  check('known not to be allowed: nothing is even tried', [r.reason, G.requests.length], ['permission', 0]);
}
{
  const { G, reply } = await world();
  G.invite('a', 'Review', T0);
  G.set((q) => (q.method === 'PATCH' ? { lost: true } : 'ok'));
  const r = await reply('a', 'accepted');
  check('it got through but the answer was lost: found out, not called failed', [r.ok, G.mine('a').responseStatus, G.writes.length], [true, 'accepted', 1]);
  check('an event that is gone', (await reply('nope', 'accepted')).reason, 'gone');
  G.invite('off-list', 'No longer invited', T0, 'needsAction', { attendees: [{ email: 'ann@example.com' }] });
  check('no longer on the guest list', [(await reply('off-list', 'accepted')).reason, G.writes.length], ['gone', 1]);
}
{
  // A refresh that was on its way before the reply answers after it.
  const { G, main, reply, create } = await world();
  G.invite('a', 'Review', T0);
  await main.listEvents(RANGE, { keep: 'events' });
  G.set((q) => (q.method === 'GET' && q.calendarId === WORK ? { late: 250 } : 'ok'));
  const slow = main.listEvents(RANGE, { keep: 'events' });
  await sleep(80);
  G.set('ok');
  await reply('a', 'accepted');
  const made = await create();
  const late = (await slow).events;
  check('an older refresh arriving late takes neither the reply nor the new event away', [late.find((e) => e.id === 'a')?.rsvp, late.filter((e) => e.id === made.events[0].id).length], ['accepted', 1]);
  const kept = await main.listEvents({ ...RANGE, force: false, cachedOnly: true }, { keep: 'events' });
  check('… and both are in what is kept for offline', [kept.events.find((e) => e.id === 'a')?.rsvp, kept.events.some((e) => e.id === made.events[0].id)], ['accepted', true]);
}

// ── one date of a series ────────────────────────────────────────────────
{
  const { G, reply, shown } = await world();
  G.weekly('s', 'Weekly', T0 - 14 * DAY, 6, (k) => (k < 2 ? 'accepted' : 'needsAction'));
  const r = [await reply('s_2', 'accepted'), await reply('s_3', 'declined', 'On leave'), await reply('s_4', 'tentative')];
  check('dates of a series: each answered by itself, no other date is touched', [r.map((x) => x.ok), answers(G, 6), G.mine('s_3').comment], [[true, true, true], 'aaadtn', 'On leave']);
  check('… one write each, to that date, never to the series', G.writes.map((x) => [x.method, x.eventId, x.sendUpdates]), [['PATCH', 's_2', 'all'], ['PATCH', 's_3', 'all'], ['PATCH', 's_4', 'all']]);
  check('… and on screen', [(await shown('s_3')).rsvp, (await shown('s_5')).rsvp], ['declined', 'needsAction']);
  G.writes.length = 0;
  const whole = await reply('s', 'accepted');
  check('handed the series itself: refused, nothing written, every date as it was', [whole.ok, whole.reason, G.writes.length, answers(G, 6)], [false, 'refused', 0, 'aaadtn']);
  // What an older or other caller might still send along changes nothing.
  const extra = await (await launch({ ...newMac(G.base), write: { enabled: true }, scopes: () => [SCOPE] }, bundle)).replyToInvite({ accountId: 'work-acct', eventId: 's_5', answer: 'declined', scope: 'all', resume: { told: true, was: null, whole: true } });
  check('… asked for all of them all the same: still that date only', [extra.ok, G.writes.map((x) => x.eventId), answers(G, 6)], [true, ['s_5'], 'aaadtd']);
}

// ── this date and the ones after it ─────────────────────────────────────
{
  const PLAN = (main, eventId, given) => main.planFollowing({ accountId: 'work-acct', eventId, given });
  /** As the window asks for it: what the plan said, and what is known of an earlier try. */
  const as = (p, answer = 'accepted', more = {}) => ({ dates: Object.fromEntries(p.dates.map((d) => [d.id, [d.rsvp]])), keep: p.kept.map((k) => k.id), whole: p.whole, lead: p.dates.find((d) => d.rsvp !== answer)?.id, ...more });
  const following = async (main, eventId, answer, { plan, more } = {}) => {
    const p = plan ?? await PLAN(main, eventId);
    const f = as(p, answer, more);
    const ask = (g = f) => main.replyToInvite({ accountId: 'work-acct', eventId, answer, following: g });
    const r = await ask();
    return { plan: p, f, ask, r, then: main.afterwards(f, answer, r) };
  };
  const all_ = (G) => G.data.events.filter((e) => e.recurringEventId === 's').map((e) => G.mine(e.id).responseStatus[0]).join('');
  const sent = (G) => G.writes.map((x) => [x.eventId, x.sendUpdates]);
  const W = 7 * DAY;
  {
    const { G, main, shown } = await world();
    G.weekly('s', 'Weekly', T0, 5);
    const plan = await PLAN(main, 's_0');
    check('following, a series nothing was said to yet: the plan', plan, { ok: true, dates: [0, 1, 2, 3, 4].map((k) => ({ id: `s_${k}`, rsvp: 'needsAction' })), last: { start: new Date(T0 + 4 * W).toISOString(), allDay: false }, kept: [], whole: true, more: false, before: false });
    check('… looking at it writes nothing', G.writes.length, 0);
    const { r } = await following(main, 's_0', 'accepted');
    check('… one write, to the series, one mail', [r.ok, r.events.length, sent(G), all_(G)], [true, 5, [['s', 'all']], 'aaaaa']);
    check('… only the user’s own answer is in it', G.writes[0].body, { attendeesOmitted: true, attendees: [{ email: WORK, responseStatus: 'accepted' }] });
    check('… and on screen', [(await shown('s_4')).rsvp, (await shown('s_4')).title, (await shown('s_4')).attendees.length], ['accepted', 'Weekly', 3]);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - 2 * W, 7, (k) => (k === 0 ? 'accepted' : 'needsAction'));
    const { r, plan } = await following(main, 's_2', 'declined');
    check('dates before it, answered or not, stay as they are', [r.ok, all_(G), plan.dates.length, plan.before], [true, 'anddddd', 5, true]);
    check('… so date by date, never to the series, and the organizer is mailed once', [G.writes.some((x) => x.eventId === 's'), sent(G)[0], sent(G).slice(1).map((x) => x[1])], [false, ['s_2', 'all'], ['none', 'none', 'none', 'none']]);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 6);
    G.mine('s_3').responseStatus = 'declined'; G.mine('s_3').comment = 'On leave';
    G.mine('s_4').responseStatus = 'needsAction'; G.mine('s_4').comment = 'Not sure yet';
    const { r, plan } = await following(main, 's_0', 'accepted');
    check('a date answered by itself, or with a note, is named and kept', [plan.kept.map((k) => [k.id, k.rsvp]), plan.dates.map((x) => x.id)], [[['s_3', 'declined'], ['s_4', 'needsAction']], ['s_0', 's_1', 's_2', 's_5']]);
    check('… answer and note, and the series itself is not written', [r.ok, all_(G), G.mine('s_3').comment, G.mine('s_4').comment, G.writes.some((x) => x.eventId === 's')], [true, 'aaadna', 'On leave', 'Not sure yet', false]);
  }
  {
    // Clicked on the one that is different: it changes, the others were so already.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4, () => 'accepted');
    G.mine('s_0').responseStatus = 'declined'; G.mine('s_2').responseStatus = 'declined';
    const { r, plan } = await following(main, 's_0', 'accepted');
    check('answered from a date that is different itself: another one like it is still kept', [r.ok, plan.kept.map((k) => k.id), all_(G), sent(G)], [true, ['s_2'], 'aada', [['s_0', 'all']]]);
  }
  {
    // Answered from here on before: the series itself doesn't show it.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 6);
    await following(main, 's_1', 'accepted');
    await main.replyToInvite({ accountId: 'work-acct', eventId: 's_3', answer: 'declined' });
    G.writes.length = 0;
    const { r, plan } = await following(main, 's_1', 'tentative');
    check('changed again from here on: they go together, the one answered since does not', [r.ok, plan.kept.map((k) => k.id), all_(G)], [true, ['s_3'], 'nttdtt']);
    G.writes.length = 0;
    const again = await following(main, 's_1', 'tentative');
    check('… the same once more: nothing is written, nobody is mailed', [again.r.ok, G.writes.length], [true, 0]);
  }
  {
    // The clicked date had the answer already: the organizer still hears of the rest, once.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4, (k) => (k === 0 ? 'accepted' : 'needsAction'));
    G.mine('s').responseStatus = 'needsAction';
    const { r } = await following(main, 's_0', 'accepted');
    check('the clicked date has it already: the others get it, one mail', [r.ok, all_(G), sent(G).map((x) => x[1])], [true, 'aaaa', ['all', 'none', 'none']]);
  }
  {
    // Moved by the organizer, not answered.
    const { G, main } = await world();
    const s = G.weekly('s', 'Weekly', T0, 4);
    s[2].start = { dateTime: new Date(T0 + 2 * W + HOUR).toISOString() }; s[2].end = { dateTime: new Date(T0 + 2 * W + 2 * HOUR).toISOString() };
    const { r } = await following(main, 's_0', 'accepted');
    check('a date the organizer moved: goes along, date by date', [r.ok, all_(G), G.writes.map((x) => x.eventId).includes('s')], [true, 'aaaa', false]);
  }
  for (const [name, n, every, start, want] of [
    ['weekly for years, new', 80, 7, T0, { ids: 53, more: [true, true], writes: [['s', 'all']] }],
    ['weekly for years, begun', 80, 7, T0 - 14 * DAY, { ids: 53, more: [true, false], writes: 53 }],
    ['every day, new', 400, 1, T0, { ids: 366, more: [true, true], writes: [['s', 'all']] }],
  ]) {
    const { G, main } = await world();
    G.pages(100);
    G.weekly('s', 'Long', start, n, () => 'needsAction', every);
    const id = `s_${Math.round((T0 - start) / DAY / every)}`;
    const { plan, r } = await following(main, id, 'accepted');
    check(`${name}: 12 months, and what becomes of the rest is said`, [plan.dates.length, [plan.more, plan.whole], r.ok, r.events.length, typeof want.writes === 'number' ? G.writes.length : sent(G)], [want.ids, want.more, true, want.ids, want.writes]);
    if (!want.more[1]) check('… and is so', [G.mine('s_54').responseStatus, G.mine('s_55').responseStatus, G.mine('s_1').responseStatus], ['accepted', 'needsAction', 'needsAction']);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Daily', T0 - DAY, 100, () => 'needsAction', 1);
    const plan = await PLAN(main, 's_1');
    const r = await main.replyToInvite({ accountId: 'work-acct', eventId: 's_1', answer: 'accepted', following: { dates: Object.fromEntries(Array.from({ length: 99 }, (_, k) => [`s_${k + 1}`, ['needsAction']])), keep: [], whole: false, lead: 'x' } });
    check('too many to write one by one: said before, refused after, nothing written', [plan.ok, plan.reason, /99 dates/.test(plan.message), r.reason, G.writes.length], [false, 'refused', true, 'refused', 0]);
  }
  {
    // An answer of its own two years from now would be lost by a write to the series.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 110);
    G.mine('s_105').responseStatus = 'declined';
    const { r } = await following(main, 's_0', 'accepted');
    check('a date answered by itself far ahead: the series itself is not written', [r.ok, G.mine('s_105').responseStatus, G.writes.some((x) => x.eventId === 's')], [true, 'declined', false]);
  }
  {
    // On the phone, between what was shown and the click.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4);
    const plan = await PLAN(main, 's_0');
    G.mine('s_2').responseStatus = 'declined';
    const { r } = await following(main, 's_0', 'accepted', { plan });
    check('answered elsewhere since it was shown: kept', [r.ok, all_(G), G.writes.some((x) => x.eventId === 's')], [true, 'aada', false]);
  }
  // What was said is what is done, whatever happened since it was said.
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 5, () => 'accepted');
    G.mine('s_3').responseStatus = 'tentative';
    const plan = await PLAN(main, 's_0');
    G.mine('s_3').responseStatus = 'accepted';
    const { r } = await following(main, 's_0', 'declined', { plan });
    check('said to stay, and by now like all the others: stays', [plan.kept.map((k) => k.id), r.ok, all_(G), G.writes.some((x) => x.eventId === 's')], [['s_3'], true, 'dddad', false]);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 5);
    const plan = await PLAN(main, 's_0');
    for (const id of ['s', 's_0', 's_1', 's_2', 's_3', 's_4']) G.mine(id).responseStatus = 'accepted';
    const { r } = await following(main, 's_0', 'declined', { plan });
    check('the whole series answered elsewhere since: only the clicked date changes', [r.ok, all_(G)], [true, 'daaaa']);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 7);
    G.mine('s_1').responseStatus = 'declined';
    const plan = await PLAN(main, 's_1');
    G.mine('s_3').responseStatus = 'declined';
    await following(main, 's_1', 'accepted', { plan });
    check('answered elsewhere, and as the clicked date was: still its own answer', all_(G), 'naadaaa');
  }
  for (const [n, own] of [[2, ['s_5']], [3, ['s_5', 's_6']], [4, ['s_5', 's_6']]]) {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - 4 * W, 4 + n, () => 'accepted');
    for (const id of own) G.mine(id).responseStatus = 'declined';
    const { plan, r } = await following(main, 's_4', 'tentative');
    check(`near its end, ${own.length} of the last ${n} answered by themselves: named and kept`, [plan.kept.map((k) => k.id), r.ok, own.every((id) => G.mine(id).responseStatus === 'declined')], [own, true, true]);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 80);
    const plan = await PLAN(main, 's_0');
    G.mine('s_2').responseStatus = 'declined';
    const { r } = await following(main, 's_0', 'accepted', { plan });
    check('it said every date for good, which is not possible any more: nothing is written', [plan.whole, r.ok, r.reason, G.writes.length], [true, false, 'changed', 0]);
  }
  {
    const { G, main } = await world();
    const s = G.weekly('s', 'Weekly', T0, 80);
    const was = structuredClone(s[2].start);
    s[2].start = { dateTime: new Date(T0 + 2 * W + HOUR / 4).toISOString() };
    const plan = await PLAN(main, 's_0');
    s[2].start = was;
    const { r } = await following(main, 's_0', 'accepted', { plan });
    check('it said 12 months: no more than that, though the series could be answered by now', [plan.whole, plan.more, r.ok, G.mine('s_60').responseStatus], [false, true, true, 'needsAction']);
  }
  {
    // Five days long, and one of them lies across the end of the 12 months.
    const { G, main } = await world();
    const d = (ms) => ({ date: new Date(ms).toISOString().slice(0, 10) });
    G.weekly('s', 'Trip', T0 - W, 80).forEach((e, k) => { const ms = T0 - W + k * W; Object.assign(e, { start: d(ms), end: d(ms + 5 * DAY), originalStartTime: d(ms) }); });
    G.pages(1);
    const plan = await PLAN(main, 's_1');
    check('all-day dates, one across the end of the 12 months: later ones are not forgotten', [plan.ok, plan.more, plan.last.allDay], [true, true, true]);
  }
  {
    const { G, main } = await world();
    const s = G.weekly('s', 'Weekly', T0, 6);
    const plan = await PLAN(main, 's_2');
    Object.assign(s[2], { start: { dateTime: new Date(T0 + W - DAY).toISOString() }, end: { dateTime: new Date(T0 + W - DAY + HOUR).toISOString() } });
    await following(main, 's_2', 'accepted', { plan });
    check('the clicked date was moved before an earlier one: that one was never mentioned, and stays', all_(G), 'nnaaaa');
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4);
    for (const id of ['s', 's_0', 's_1', 's_2', 's_3']) G.mine(id).comment = 'From my phone';
    const { plan, r } = await following(main, 's_0', 'accepted');
    check('a note on the series: its dates go along, date by date; Google drops the note with the old answer', [plan.dates.length, r.ok, all_(G), G.writes.some((x) => x.eventId === 's'), G.mine('s_2').comment], [4, true, 'aaaa', false, undefined]);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4);
    G.mine('s_0').comment = 'Back at noon';
    const { r } = await following(main, 's_0', 'accepted');
    check('a note on the clicked date itself: the series is not written; Google drops the note with the old answer', [r.ok, all_(G), G.mine('s_0').comment, G.writes.some((x) => x.eventId === 's')], [true, 'aaaa', undefined, false]);
  }
  {
    // Google may send fewer at a time than it was asked for.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 80);
    Object.assign(G.mine('s_70'), { responseStatus: 'declined', comment: 'On leave' });
    G.pages(10);
    const { plan, r } = await following(main, 's_0', 'accepted');
    check('… nor when Google sends the dates in small pages: answer and note are still there', [plan.whole, r.ok, G.mine('s_70').responseStatus, G.mine('s_70').comment, G.writes.some((x) => x.eventId === 's')], [false, true, 'declined', 'On leave', false]);
  }
  {
    // The clicked date has the answer already, so the mail goes with the next; that one gets through, but nobody hears of it.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 6, (k) => (k === 1 ? 'accepted' : 'needsAction'));
    const plan = await PLAN(main, 's_1');
    let gone = false;
    G.set((q) => { if (q.method === 'PATCH') { gone = true; return { lost: true }; } return gone ? 'reset' : 'ok'; });
    const { r, ask, then } = await following(main, 's_1', 'accepted', { plan });
    G.set('ok');
    check('the mail went with the second date and Google’s word got lost: tried again, no second mail', [r.ok, (await ask(then)).ok, all_(G), sent(G).filter((x) => x[1] === 'all')], [false, true, 'naaaaa', [['s_2', 'all']]]);
    // One of them is unanswered again since: that is news.
    const done = main.afterwards(then, 'accepted', { ok: true, events: plan.dates.map((d) => ({ id: d.id })) });
    G.mine('s_4').responseStatus = 'needsAction';
    check('… all done, then one date is open again: the organizer hears of it', [done.lead, (await following(main, 's_1', 'accepted')).r.ok, sent(G).filter((x) => x[1] === 'all').pop()], [undefined, true, ['s_4', 'all']]);
  }
  {
    // As a yCal that was killed would try again: it doesn't know who was told.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4);
    G.set((q) => (q.method === 'PATCH' ? { slow: true } : 'ok'));
    const { ask } = await following(main, 's_0', 'accepted');
    G.set('ok');
    check('the series has it, its dates not yet, tried again by one who doesn’t know: no second mail', [(await ask()).ok, all_(G), G.writes.filter((x) => x.sendUpdates === 'all').length], [true, 'aaaa', 1]);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Daily', T0, 100, () => 'needsAction', 1);
    G.set((q) => (q.method === 'PATCH' ? { slow: true } : 'ok'));
    const { r, ask, then } = await following(main, 's_0', 'accepted');
    const again = await ask(then);
    check('… too many to write one by one meanwhile: not called refused, nothing more is written', [r.reason, again.reason, G.writes.length], ['unknown', 'unknown', 1]);
  }
  {
    // Answered from here on, then the organizer moves the series: Google clears the answers.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 6);
    G.mine('s_4').responseStatus = 'declined';
    const { then } = await following(main, 's_1', 'accepted');
    for (let k = 0; k < 6; k++) G.mine(`s_${k}`).responseStatus = 'needsAction';
    const plan = await PLAN(main, 's_1', then);
    check('the answers are gone since: they are unanswered dates like any other', [plan.dates.length, plan.kept], [5, []]);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 6);
    G.mine('s_4').responseStatus = 'declined';
    const one = await following(main, 's_1', 'declined');
    check('said to stay, though it has the same answer as the others by now: still its own', (await PLAN(main, 's_1', one.then)).kept.map((k) => k.id), ['s_4']);
    const dates = { x: ['needsAction'], y: ['needsAction'], z: ['accepted'] };
    const f = { dates, keep: [], whole: false, lead: 'x' };
    check('what is known of the dates afterwards', [
      main.afterwards(f, 'declined', { ok: true, events: [{ id: 'x' }, { id: 'z' }] }).dates,
      main.afterwards(f, 'declined', { ok: false, reason: 'partial', told: true, events: [{ id: 'x' }] }),
      main.afterwards(f, 'declined', { ok: false, reason: 'offline' }).dates,
    ], [{ x: ['declined'], z: ['declined'] }, { dates: { x: ['declined'], y: ['needsAction', 'declined'], z: ['accepted', 'declined'] }, keep: [], whole: false, lead: 'x', told: true }, dates]);
  }
  {
    // Told apart after it stopped: answered by itself.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 9);
    let n = 0;
    G.set((q) => (q.method === 'PATCH' && ++n > 3 ? { status: 403, reason: 'forbidden' } : 'ok'));
    const { ask, then } = await following(main, 's_1', 'accepted');
    G.set('ok');
    await main.replyToInvite({ accountId: 'work-acct', eventId: 's_1', answer: 'declined' });
    const again = await ask(main.leaveOut(then, 's_1'));
    check('the clicked date answered by itself, then the rest tried again: it stays', [again.ok, all_(G), G.writes.filter((x) => x.sendUpdates === 'all').length], [true, 'ndaaaaaaa', 2]);
  }
  // Half-way: every way it can stop.
  for (const [name, rule, why] of [
    ['Google refuses', { status: 403, reason: 'forbidden' }, /Google refused it/], ['the network goes', 'reset', /Google didn’t answer/], ['no answer', 'hang', /./],
    ['too fast, for good', 429, /too many requests/],
  ]) {
    const { G, main, shown } = await world();
    G.weekly('s', 'Weekly', T0 - W, 9);
    const plan = await PLAN(main, 's_1');
    let n = 0;
    G.set((q) => (q.method === 'PATCH' && ++n > 3 ? rule : 'ok'));
    const { r, ask, then } = await following(main, 's_1', 'accepted', { plan });
    const got = [...all_(G)].filter((x) => x === 'a').length;
    check(`half-way, ${name}: says how many, which not, and why`, [r.ok, r.reason, got === r.events.length && got === 3, r.message.startsWith(`${got} of 8 dates have your reply. Not yet: `), / and 2 more\. /.test(r.message), why.test(r.message)], [false, 'partial', true, true, true, true]);
    check('… those that have it are shown so, the others not', [(await shown('s_1'))?.rsvp, (await shown('s_8'))?.rsvp], ['accepted', 'needsAction']);
    G.set('ok');
    const seen = await PLAN(main, 's_1', then);
    check('… looked at again: still the same dates', [seen.dates.length, seen.kept], [8, []]);
    const before = G.writes.length;
    const again = await ask(then);
    check('… tried again: only the rest, no second mail', [again.ok, all_(G), G.writes.length - before, G.writes.filter((x) => x.sendUpdates === 'all').length], [true, 'naaaaaaaa', 5, 1]);
  }
  {
    // Google turns many writes in a row away, as the real one does: every tenth date four times over.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 60);
    const turnedAway = new Map();
    let starts = 0; let most = 0; let refused = 0;
    G.set((q) => {
      if (q.method !== 'PATCH') return 'ok';
      most = Math.max(most, ++starts - refused - G.writes.length);
      const k = Number(q.path.split('_').pop());
      const n = turnedAway.get(k) ?? 0;
      if (k % 10 || n >= 4) return { delay: 2 };
      turnedAway.set(k, n + 1); refused++;
      return { status: 403, reason: 'rateLimitExceeded' };
    });
    const { plan, r } = await following(main, 's_1', 'accepted');
    check('a year of a weekly series, turned away again and again: all of them in one go', [plan.dates.length, r.ok, all_(G)], [53, true, `n${'a'.repeat(53)}${'n'.repeat(6)}`]);
    check('… each written once, one at a time, one mail', [G.writes.length, new Set(G.writes.map((x) => x.eventId)).size, most, G.writes.filter((x) => x.sendUpdates === 'all').length, refused], [53, 53, 1, 1, 20]);
  }
  {
    // It doesn't go on for ever: three minutes for all of them.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 9);
    let n = 0;
    G.set((q) => { if (q.method !== 'PATCH' || ++n < 4) return 'ok'; clock.ahead += 60_000; return 429; });
    const { r, ask, then } = await following(main, 's_1', 'accepted');
    check('turned away for minutes: it stops, and says how far it got', [r.reason, n, /^3 of 8 dates have your reply\. .*too many requests/.test(r.message)], ['partial', 6, true]);
    clock.ahead = 0;
    G.set('ok');
    check('… tried again: the rest, no second mail', [(await ask(then)).ok, all_(G), G.writes.filter((x) => x.sendUpdates === 'all').length], [true, 'naaaaaaaa', 1]);
  }
  {
    // Changed their mind after it stopped: the old answer is no answer of a date's own.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 8, (k) => (k ? 'accepted' : 'needsAction'));
    G.mine('s').responseStatus = 'needsAction'; G.mine('s_5').responseStatus = 'tentative';
    let n = 0;
    G.set((q) => (q.method === 'PATCH' && ++n > 4 ? 503 : 'ok'));
    const { then } = await following(main, 's_1', 'declined');
    G.set('ok');
    const plan = await PLAN(main, 's_1', then);
    const { r } = await following(main, 's_1', 'accepted', { plan });
    check('stopped half-way, then another answer: all of them get it, the one kept stays kept', [plan.kept.map((k) => k.id), r.ok, all_(G)], [['s_5'], true, 'naaaataa']);
  }
  for (const [name, rule, want] of [
    ['no network', () => 'reset', 'offline'], ['Google refuses the first', (q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok'), 'refused'],
    ['its dates can’t be read', (q) => (q.path.endsWith('/instances') ? 503 : 'ok'), 'offline'], ['the sign-in has expired', (q) => (q.method === 'PATCH' ? 401 : 'ok'), 'permission'],
  ]) for (const start of [T0, T0 - W]) {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', start, 5);
    const id = start === T0 ? 's_0' : 's_1';
    const plan = await PLAN(main, id);
    G.set(rule);
    const { r } = await following(main, id, 'accepted', { plan });
    check(`following, ${name} (${start === T0 ? 'new' : 'begun'} series): not sent, nothing changed`, [r.ok, r.reason, all_(G), G.writes.length], [false, want, 'nnnnn', 0]);
    if (want === 'offline') check('… nor can it be said which dates', (await PLAN(main, id)).ok, false);
  }
  {
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4);
    const plan = await PLAN(main, 's_0');
    G.set((q) => (q.method === 'PATCH' ? { lost: true } : 'ok'));
    const { r } = await following(main, 's_0', 'accepted', { plan });
    check('the series was answered but Google’s word got lost: found out', [r.ok, all_(G), G.writes.length], [true, 'aaaa', 1]);
  }
  {
    // Google has the series' answer and not yet the dates'.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0, 4);
    const plan = await PLAN(main, 's_0');
    G.set((q) => (q.method === 'PATCH' ? { slow: true } : 'ok'));
    const { r, ask, then } = await following(main, 's_0', 'accepted', { plan });
    check('taken for the series, not shown on its dates: not called done', [r.ok, r.reason, all_(G)], [false, 'unknown', 'nnnn']);
    G.set('ok');
    check('… tried again: done, and no second mail, whether the window knew or not', [(await ask(then)).ok, all_(G), G.writes.filter((x) => x.sendUpdates === 'all').length], [true, 'aaaa', 1]);
  }
  {
    const { G, main } = await world();
    const mine = { attendees: [{ email: WORK, self: true, organizer: true, responseStatus: 'accepted' }, { email: 'ann@example.com', responseStatus: 'accepted' }] };
    for (const e of G.weekly('s', 'Mine', T0, 3)) Object.assign(e, structuredClone(mine));
    G.weekly('p', 'Past', T0 - 3 * W, 6);
    G.invite('one', 'One date only', T0, 'needsAction', { recurringEventId: 'not-mine' });
    G.invite('a', 'Review', T0);
    const none = { dates: {}, keep: [], whole: false, lead: 'x' };
    const ask = (eventId) => main.replyToInvite({ accountId: 'work-acct', eventId, answer: 'declined', following: none });
    check('not for the user’s own series, a date that is over, one date of a series they are not in, or one event', [
      (await ask('s_0')).message, (await ask('p_0')).message, (await ask('one')).message, G.writes.length, (await ask('s')).message, (await ask('a')).ok, G.writes.length,
    ], ['You’re the organizer of this event.', 'This date is over.', 'You’re invited to this date only, not to the series.', 0, 'yCal answers the dates of a series, not the series.', true, 1]);
    check('… and the plan says the same', [(await PLAN(main, 's_0')).message, (await PLAN(main, 'one')).message, (await PLAN(main, 'a')).ok], ['You’re the organizer of this event.', 'You’re invited to this date only, not to the series.', false]);
  }
  {
    const { G, main } = await world({ write: { enabled: false } });
    G.weekly('s', 'Weekly', T0, 3);
    G.requests.length = 0;
    check('switched off: no plan, no request', [(await PLAN(main, 's_0')).reason, G.requests.length], ['off', 0]);
  }
  {
    // One after the other, whatever they are.
    const { G, main, reply } = await world();
    G.weekly('s', 'Weekly', T0 - W, 6);
    const plan = await PLAN(main, 's_1');
    const [a, b] = await Promise.all([following(main, 's_1', 'accepted', { plan }), reply('s_3', 'declined')]);
    check('one date answered while the others are on their way: the later answer stands', [a.r.ok, b.ok, all_(G)], [true, true, 'naadaa']);
  }
  {
    // The window closes, yCal is killed: the outbox knows the dates too.
    const { G, main } = await world();
    G.weekly('s', 'Weekly', T0 - W, 6);
    const told = [];
    let sentTo = 0;
    main.onReplies({ sent: () => { sentTo++; }, unheard: (_t, x) => told.push(x), missed: () => {} });
    const plan = await PLAN(main, 's_1');
    const f = as(plan);
    const req = { accountId: 'work-acct', eventId: 's_1', answer: 'accepted', note: '', following: f, event: { id: 's_1', accountId: 'work-acct', calendarId: WORK, title: 'Weekly', rsvp: 'needsAction', recurringEventId: 's' } };
    let n = 0;
    G.set((q) => (q.method === 'PATCH' && ++n > 2 ? { status: 403, reason: 'forbidden' } : 'ok'));
    const going = main.sendReply(req);
    main.replyWindowGone();
    await going;
    check('stopped half-way with no window open: a notification says how far it got', [told.length, /2 of 5 dates have your reply/.test(told[0]), sentTo], [1, true, 1]);
    const m = await main.missedReplies();
    check('… and the next window is told, with its dates', [m.length, m[0].result.reason, Object.keys(m[0].req.following.dates).length], [1, 'partial', 5]);
    G.set('ok');
    check('… and can try again', [(await main.sendReply(m[0].req)).ok, all_(G)], [true, 'naaaaa']);
    fs.writeFileSync(path.join(globalThis.__offline.userData, 'reply-outbox.json'), JSON.stringify([req]));
    G.mine('s_4').responseStatus = 'needsAction';
    const next = await launch(globalThis.__offline, bundle);
    const left = await next.missedReplies();
    check('killed half-way: the next start says it is not all there, and sends nothing by itself', [left.length, left[0]?.result.reason, /only the rest/.test(left[0]?.result.message), all_(G)], [1, 'partial', true, 'naaana']);
    G.mine('s_4').responseStatus = 'accepted';
    check('asked whether Google has it: every date counts', [await main.hasReply(req), (G.mine('s_4').responseStatus = 'needsAction', await main.hasReply(req))], [true, false]);
  }
}
{
  // The first is slow: the second must not overtake it.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 3);
  G.invite('a', 'Review', T0);
  let n = 0;
  G.set((q) => (q.method === 'PATCH' && ++n === 1 ? { delay: 250 } : 'ok'));
  const r = await Promise.all([reply('s_1', 'accepted'), reply('a', 'accepted'), reply('s_1', 'declined'), reply('nope', 'accepted'), reply('s_2', 'tentative')]);
  check('several at once: sent in the order they were asked for, one that fails holds up nobody', [r.map((x) => x.ok), G.writes.map((x) => x.eventId), answers(G, 3), G.mine('a').responseStatus], [[true, true, true, false, true], ['s_1', 'a', 's_1', 's_2'], 'ndt', 'accepted']);
}
{
  const { G, reply } = await world();
  G.invite('a', 'Review', T0);
  let n = 0;
  G.set((q) => (q.method === 'PATCH' && ++n === 1 ? { status: 403, reason: 'rateLimitExceeded' } : 'ok'));
  const r = await reply('a', 'accepted');
  check('Google asks to slow down: waited, then answered', [r.ok, G.mine('a').responseStatus, G.writes.length, n], [true, 'accepted', 1, 2]);
}
for (const [name, rule, tries] of [['429 every time', 429, 4], ['403 userRateLimitExceeded every time', { status: 403, reason: 'userRateLimitExceeded' }, 4], ['the day’s quota used up', { status: 403, reason: 'quotaExceeded' }, 1]]) {
  const { G, reply } = await world();
  G.invite('a', 'Review', T0);
  let n = 0;
  G.set((q) => { if (q.method !== 'PATCH') return 'ok'; n++; return rule; });
  const r = await reply('a', 'accepted');
  check(`${name}: ${tries === 1 ? 'not tried again' : 'given up after three more tries'}`, [r.ok, r.reason, /too many requests/.test(r.message), n], [false, 'refused', true, tries]);
}
{
  const { G, reply } = await world();
  G.invite('mine', 'My own meeting', T0, 'accepted', { attendees: [{ email: WORK, self: true, organizer: true, responseStatus: 'accepted', comment: 'mine' }, { email: 'ann@example.com', responseStatus: 'accepted', comment: 'hers' }] });
  const r = await reply('mine', 'declined', 'a note');
  check('an event the user organizes: their own answer changes, nobody is mailed', [r.ok, r.events?.[0].rsvp, G.writes.map((w) => [w.sendUpdates, w.body])],
    [true, 'declined', [['none', { attendeesOmitted: true, attendees: [{ email: WORK, responseStatus: 'declined' }] }]]]);
  check('… and the guests stay as they were', G.data.events.find((e) => e.id === 'mine').attendees.find((a) => a.email === 'ann@example.com'), { email: 'ann@example.com', responseStatus: 'accepted', comment: 'hers' });
}

// ── already so ──────────────────────────────────────────────────────────
{
  const { G, reply } = await world();
  G.invite('a', 'Review', T0, 'accepted');
  const r = await reply('a', 'accepted');
  check('Google has that answer already: a success, and no second mail', [r.ok, r.events?.[0].rsvp, G.writes.length], [true, 'accepted', 0]);
  check('… unless there is a note to add', [(await reply('a', 'accepted', 'Late')).ok, G.writes.length, G.mine('a').comment], [true, 1, 'Late']);
  check('… once', [(await reply('a', 'accepted', 'Late')).ok, G.writes.length], [true, 1]);
  check('… another note is another reply', [(await reply('a', 'accepted', 'Very late')).ok, G.writes.length, G.mine('a').comment], [true, 2, 'Very late']);
  G.set((q) => (q.method === 'PATCH' ? 503 : 'ok'));
  const lost = await reply('a', 'accepted', 'Not coming before noon');
  check('a note that never arrived is not called sent, though the answer is there', [lost.ok, lost.reason, G.mine('a').comment], [false, 'unknown', 'Very late']);
  G.set((q) => (q.method === 'PATCH' ? { lost: true } : 'ok'));
  check('… one that did arrive, unheard, is', [(await reply('a', 'accepted', 'At noon')).ok, G.mine('a').comment], [true, 'At noon']);
}

// ── shown as given, and the window or yCal goes away ────────────────────
{
  const start = async (o = {}) => {
    const G = await writableGoogle();
    all.push(G);
    const mac = { ...newMac(G.base), write: { enabled: true }, scopes: () => [SCOPE] };
    for (const id of ['a', 'b']) G.invite(id, `Review ${id}`, T0);
    const run = async () => {
      const main = await launch(mac, bundle);
      const told = [];
      const heard = { sent: 0, missed: 0 };
      main.onReplies({ sent: () => { heard.sent++; }, unheard: (_t, body) => told.push(body), missed: () => { heard.missed++; } });
      return { main, told, heard, userData: mac.userData };
    };
    const ask = (id, answer = 'accepted') => ({ accountId: 'work-acct', eventId: id, answer, note: '', event: { id, accountId: 'work-acct', calendarId: WORK, title: `Review ${id}`, rsvp: 'needsAction' } });
    const file = path.join(mac.userData, 'reply-outbox.json');
    return { G, run, ask, kept: () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).map((r) => r.eventId) : null), ...o };
  };
  /** What a yCal that was killed leaves on disk. */
  const leave = (run, ...reqs) => fs.writeFileSync(path.join(run.userData, 'reply-outbox.json'), JSON.stringify(reqs));
  const until = async (fn) => { for (let k = 0; k < 100 && !fn(); k++) await sleep(20); };
  const refuse = (q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok');
  {
    const w = await start();
    const { main, told, heard } = await w.run();
    check('nothing given: a quit waits for nothing', main.repliesBeforeQuit(), null);
    const sent = main.sendReply(w.ask('a'));
    check('on its way: on disk', w.kept(), ['a']);
    main.replyWindowGone();
    main.replyWindowGone();
    await sent;
    check('the window closes meanwhile: it arrives, once, and nothing is kept', [w.G.writes.map((x) => x.body.attendees[0].responseStatus), w.kept(), told], [['accepted'], null, []]);
    check('… and whoever follows the calendar hears of it', heard, { sent: 1, missed: 0 });
  }
  {
    const w = await start();
    const { main } = await w.run();
    const sent = [main.sendReply(w.ask('a')), main.sendReply(w.ask('b', 'accepted')), main.sendReply(w.ask('b', 'declined'))];
    const quit = main.repliesBeforeQuit();
    check('a quit with several on their way: it waits', [!!quit, w.G.writes.length], [true, 0]);
    await quit;
    check('… all are at Google, in order, and nothing is kept', [(await Promise.all(sent)).map((r) => r.ok), w.G.writes.map((x) => x.eventId), w.G.mine('a').responseStatus, w.G.mine('b').responseStatus, w.kept()], [[true, true, true], ['a', 'b', 'b'], 'accepted', 'declined', null]);
  }
  {
    const w = await start();
    const { main, told, heard: hooks } = await w.run();
    w.G.set(refuse);
    void main.sendReply(w.ask('a'));
    main.replyWindowGone();
    await until(() => told.length);
    check('refused with no window open: a notification says so, and it is kept', [told.length, /Review a/.test(told[0]), w.kept()], [1, true, ['a']]);
    const m = await main.missedReplies();
    check('… and a window opened meanwhile is told to ask', hooks, { sent: 0, missed: 1 });
    check('… the next window is told why, once', [m.map((x) => [x.req.eventId, x.result.reason]), await main.missedReplies(), w.kept()], [[['a', 'refused']], [], null]);
    const heard = await main.sendReply(w.ask('a'));
    check('refused with the window open: it says so itself', [heard.ok, told.length, w.kept()], [false, 1, null]);
  }
  {
    const w = await start();
    const first = await w.run();
    leave(first, w.ask('a'));
    const { main } = await w.run();
    check('killed with one on its way: the next start says it never went out, and sends nothing by itself', [(await main.missedReplies()).map((x) => [x.req.eventId, x.result.reason]), w.G.writes.length, w.kept()], [[['a', 'offline']], 0, null]);
  }
  {
    const w = await start();
    const first = await w.run();
    leave(first, w.ask('b'), { ...w.ask('a', 'declined'), note: 'On leave' });
    w.G.mine('b').responseStatus = 'accepted';
    w.G.mine('a').responseStatus = 'declined';
    const { main } = await w.run();
    check('killed, but Google has the answer: nothing to say, unless the note is missing', (await main.missedReplies()).map((x) => [x.req.eventId, x.req.note]), [['a', 'On leave']]);
  }
  {
    const w = await start();
    const first = await w.run();
    leave(first, w.ask('a'));
    w.G.set(() => 'reset');
    const { main } = await w.run();
    check('killed, and Google can’t be asked: says it can’t tell', (await main.missedReplies()).map((x) => x.result.reason), ['unknown']);
  }
  {
    const w = await start();
    const { main, heard } = await w.run();
    let patched = false;
    w.G.set((q) => { if (q.method === 'PATCH') patched = true; return patched ? 'hang' : 'ok'; });      // the write, then the look at what became of it
    void main.sendReply(w.ask('a'));
    const t = Date.now();
    await main.repliesBeforeQuit();
    const took = Date.now() - t;
    truthy('Google keeps it waiting: a quit is held up for so long only', took > 450 && took < 700, `${took} ms`);
    w.G.set('ok');
    await sleep(500);
    check('… no window about to go is told in its place', heard.missed, 0);
    const next = await w.run();
    check('… and the reply is not forgotten', (await next.main.missedReplies()).map((x) => x.req.eventId), ['a']);
  }
}

// ── creating ────────────────────────────────────────────────────────────
{
  const { G, create, shown } = await world();
  const r = await create();
  const w = G.writes[0];
  check('create: what is asked of Google', [w.method, w.calendarId, w.sendUpdates, w.body.summary, w.body.start, w.body.end.timeZone], ['POST', WORK, 'all', 'Planning', { dateTime: new Date(T0).toISOString(), timeZone: 'Asia/Taipei' }, 'Asia/Taipei']);
  check('create: the user is on the guest list, going', w.body.attendees, [{ email: WORK, responseStatus: 'accepted' }, { email: 'ann@example.com' }, { email: 'bob@example.com' }]);
  truthy('create: an id Google takes', /^[0-9a-v]{5,1024}$/.test(w.body.id), w.body.id);
  const e = await shown(r.events[0].id);
  check('create: read back the same', [e.title, Date.parse(e.start), Date.parse(e.end), e.rsvp, e.attendees.length], ['Planning', T0, T0 + HOUR, 'accepted', 3]);
  check('create again with the same form: still one event, no second invitation', [(await create()).ok, G.data.events.filter((x) => x.summary === 'Planning').length, G.writes.filter((x) => x.method !== 'POST').length], [true, 1, 0]);
}
{
  const { G, create } = await world();
  await create({ guests: [] });
  check('create without guests: no guest list, no mail', [G.writes[0].sendUpdates, 'attendees' in G.writes[0].body], ['none', false]);
  await create({ requestId: 'r2', guests: [WORK, 'WORK@example.com '] });
  check('create with only the user as guest: the same', [G.writes[1].sendUpdates, 'attendees' in G.writes[1].body], ['none', false]);
}
{
  const { G, create } = await world();
  G.set((q) => (q.method === 'POST' ? { lost: true } : 'ok'));
  const r = await create();
  check('created but the answer was lost: found out', [r.ok, G.data.events.filter((e) => e.summary === 'Planning').length], [true, 1]);
}
{
  const { G, create } = await world();
  let dead = false;
  G.set((q) => { if (q.method === 'POST') { dead = true; return { lost: true }; } return dead ? 'reset' : 'ok'; });
  const r = await create();
  check('… and Google can’t be asked: says it can’t tell', [r.ok, r.reason, /can’t tell/.test(r.message)], [false, 'unknown', true]);
  G.set('ok');
  const again = await create({ title: 'Planning, longer', end: new Date(T0 + 2 * HOUR).toISOString() });
  check('… tried again after a change: the one event, brought up to date', [again.ok, G.data.events.filter((e) => /^Planning/.test(e.summary)).map((e) => [e.summary, Date.parse(e.end.dateTime)])], [true, [['Planning, longer', T0 + 2 * HOUR]]]);
}
/** The first try got through, and nobody could tell. */
const half = async (o) => {
  const w = await world();
  let dead = false;
  w.G.set((q) => { if (q.method === 'POST') { dead = true; return { lost: true }; } return dead ? 'reset' : 'ok'; });
  const first = await w.create(o);
  w.G.writes.length = 0;
  return { ...w, first };
};
for (const [name, rule, says] of [['refused', { status: 403, reason: 'forbidden' }, ', but without your latest changes. '], ['cut off', 'reset', '; yCal can’t tell whether your latest changes are in it. '], ['not allowed', { status: 403, reason: 'insufficientPermissions' }, ', but without your latest changes. ']]) {
  const { G, create, first } = await half();
  G.set((q) => (q.method === 'PATCH' ? rule : 'ok'));
  const r = await create({ title: 'Planning, longer' });
  check(`created before, and its update is ${name}: says it is there, and what of the changes`, [first.reason, r.ok, r.reason, r.message.startsWith(`The event was already created by an earlier try${says}`), G.data.events.filter((e) => /^Planning/.test(e.summary)).map((e) => e.summary)], ['unknown', false, 'created', true, ['Planning']]);
  G.set('ok');
  check('… tried again: up to date, still one event', [(await create({ title: 'Planning, longer' })).ok, G.data.events.filter((e) => /^Planning/.test(e.summary)).map((e) => e.summary)], [true, ['Planning, longer']]);
}
{
  const { G, create } = await half();
  G.set('ok');
  const r = await create({ guests: [] });
  const w = G.writes.find((x) => x.method === 'PATCH');
  check('created before, then every guest taken off: they are off it, and told', [r.ok, w?.body.attendees, w?.sendUpdates, G.data.events.find((e) => e.summary === 'Planning').attendees], [true, [], 'all', []]);
}
{
  const { G, create } = await half({ guests: [] });
  G.set('ok');
  const r = await create({ guests: [], title: 'Planning, longer' });
  check('created before without guests, changed: nobody is mailed', [r.ok, G.writes.filter((x) => x.method === 'PATCH').map((x) => x.sendUpdates)], [true, ['none']]);
}
{
  const { G, create } = await world();
  const r = await Promise.all([create(), create(), create()]);
  check('pressed three times at once: one event', [r.every((x) => x.ok), G.data.events.filter((e) => e.summary === 'Planning').length], [true, 1]);
}
for (const [name, rule, want] of [
  ['no network', () => 'reset', 'unknown'],
  ['Google refuses', (q) => (q.method === 'POST' ? { status: 403, reason: 'forbidden' } : 'ok'), 'refused'],
  ['the sign-in may not write', (q) => (q.method === 'POST' ? { status: 403, reason: 'insufficientPermissions' } : 'ok'), 'permission'],
  ['Google has a problem', (q) => (q.method === 'POST' ? 500 : 'ok'), 'unknown'],
]) {
  const { G, create } = await world();
  G.set(rule);
  const r = await create();
  check(`create, ${name}: said, and no event`, [r.ok, r.reason, G.data.events.some((e) => e.summary === 'Planning')], [false, want, false]);
}
{
  const { G, create } = await world();
  check('create on a calendar that isn’t the user’s own', (await create({ calendarId: 'colleague@example.com' })).reason, 'refused');
  check('create with something that isn’t an address', (await create({ guests: ['ann'] })).reason, 'refused');
  check('create ending before it starts', (await create({ end: new Date(T0 - HOUR).toISOString() })).reason, 'refused');
  check('… nothing was sent', G.writes.length, 0);
}
{
  // Nothing listens there: the request never leaves the Mac.
  const a = await world();
  a.G.invite('a', 'Review', T0);
  globalThis.__offline.base = 'http://127.0.0.1:1';
  check('offline: a reply says so', (await a.reply('a', 'accepted')).reason, 'offline');
  const b = await world();
  globalThis.__offline.base = 'http://127.0.0.1:1';
  check('offline: so does a new event', (await b.create()).reason, 'offline');
}

// ── changing ────────────────────────────────────────────────────────────
{
  const iso = (ms) => new Date(ms).toISOString();
  const was = { title: 'Mine', start: iso(T0), end: iso(T0 + HOUR / 2) };
  const own = async (more = {}, o = {}) => {
    const x = await world(o);
    x.G.own('m', 'Mine', T0, more);
    await x.main.listEvents(RANGE, { keep: 'events' });
    x.edit = (req = {}) => x.main.editCalendarEvent({ accountId: 'work-acct', calendarId: WORK, eventId: 'm', was, add: [], remove: [], timeZone: 'Asia/Taipei', ...req });
    x.at = () => x.G.data.events.find((e) => e.id === 'm');
    x.who = () => (x.at().attendees ?? []).map((a) => `${a.email.split('@')[0]}:${a.responseStatus}${a.comment ? `:${a.comment}` : ''}${a.optional ? ':optional' : ''}`).join(' ');
    return x;
  };
  const ALL = 'work:accepted ann:accepted:see you bob:tentative:optional';
  {
    const { G, edit, who, shown } = await own();
    const r = await edit({ title: ' Mine, renamed ' });
    check('a new title: only the title is sent, and the guests are told', [r.ok, G.writes.map((w) => [w.sendUpdates, w.body])], [true, [['all', { summary: 'Mine, renamed' }]]]);
    check('… everybody’s answer stays, and it is on screen', [who(), (await shown('m')).title], [ALL, 'Mine, renamed']);
  }
  {
    const { G, edit, who, shown } = await own({ start: { dateTime: iso(T0), timeZone: 'America/New_York' }, end: { dateTime: iso(T0 + HOUR / 2), timeZone: 'America/New_York' } });
    const time = { start: iso(T0 + DAY), end: iso(T0 + DAY + HOUR) };
    const r = await edit({ time });
    check('a new time: only the time, in the event’s own time zone', [r.ok, G.writes.map((w) => w.body)], [true, [{ start: { dateTime: time.start, timeZone: 'America/New_York' }, end: { dateTime: time.end, timeZone: 'America/New_York' } }]]);
    check('… the row shows what Google made of the answers', [who(), r.events[0].attendees.map((a) => a.rsvp)], ['work:accepted ann:needsAction bob:needsAction:optional', ['accepted', 'needsAction', 'needsAction']]);
    check('… and it moved on screen, once', [(await shown('m')).start, (await shown('m', { ...RANGE, timeMax: iso(T0 + DAY - 1) })) ?? null], [time.start, null]);
  }
  {
    const { G, edit, who } = await own();
    const r = await edit({ add: ['Carl@Example.com', 'ANN@example.com', WORK], remove: ['bob@example.com'] });
    check('guests: one added, one taken off, nobody twice; who stays keeps answer and note', [r.ok, who(), G.writes.length, G.writes[0].sendUpdates], [true, 'work:accepted ann:accepted:see you carl:needsAction', 1, 'all']);
    const all = await edit({ remove: ['ann@example.com', 'carl@example.com'] });
    check('all of them taken off: they are told', [all.ok, G.writes[1].body, G.writes[1].sendUpdates], [true, { attendees: [] }, 'all']);
  }
  {
    const { G, edit, who } = await own({ attendees: undefined });
    const alone = await edit({ title: 'Quiet' });
    const r = await edit({ was: { ...was, title: 'Quiet' }, add: ['ann@example.com'] });
    check('an event without guests: no mail; the first guest brings the user onto the list', [alone.ok, r.ok, who(), G.writes.map((w) => w.sendUpdates)], [true, true, 'work:accepted ann:needsAction', ['none', 'all']]);
  }
  {
    const { G, edit, at } = await own();
    at().summary = 'Named by Bob'; at().attendees[2].responseStatus = 'accepted'; delete at().etag;
    const r = await edit({ title: 'Mine 2' });
    check('its title was changed elsewhere since the form opened: not written over', [r.reason, r.message, G.writes.length], ['changed', 'Its title was changed in Google Calendar meanwhile.', 0]);
    const t = await edit({ time: { start: iso(T0), end: iso(T0 + HOUR) } });
    check('… another part can still be changed, with the new title and answer left alone', [t.ok, at().summary, at().attendees[2].responseStatus], [true, 'Named by Bob', 'accepted']);
    const late = await edit({ time: { start: iso(T0 + HOUR), end: iso(T0 + 2 * HOUR) } });
    check('… and a time changed elsewhere is not written over either', [late.reason, G.writes.length], ['changed', 1]);
  }
  {
    const { G, edit, at, who } = await own();
    G.set((q) => { if (q.method === 'PATCH') { at().attendees[2].responseStatus = 'declined'; at().etag = '"other"'; } return 'ok'; });
    const r = await edit({ remove: ['ann@example.com'] });
    check('a guest answers between reading and writing: refused by Google, nothing lost', [r.reason, who()], ['changed', 'work:accepted ann:accepted:see you bob:declined:optional']);
    G.set(() => 'ok');
    check('… and saving again works', [(await edit({ remove: ['ann@example.com'] })).ok, who()], [true, 'work:accepted bob:declined:optional']);
  }
  {
    const { G, edit } = await own();
    G.set((q) => (q.method === 'PATCH' ? { lost: true } : 'ok'));
    const r = await edit({ title: 'Mine 2', add: ['carl@example.com'] });
    check('it got through but the answer was lost: found out', [r.ok, r.events?.[0].title, G.writes.length], [true, 'Mine 2', 1]);
  }
  {
    const { G, edit } = await own();
    let dead = false;
    G.set((q) => { if (q.method === 'PATCH') { dead = true; return { lost: true }; } return dead ? 'reset' : 'ok'; });
    const r = await edit({ title: 'Mine 2', add: ['carl@example.com'] });
    check('nobody can tell: says so', [r.reason, /can’t tell whether your changes were saved/.test(r.message)], ['unknown', true]);
    G.set(() => 'ok');
    const again = await edit({ title: 'Mine 2', add: ['carl@example.com'] });
    check('… saving again sends nothing: it is there already', [again.ok, again.events?.[0].title, G.writes.length], [true, 'Mine 2', 1]);
  }
  {
    const { edit, G } = await own();
    G.set((q) => (q.method === 'PATCH' ? { ignore: true } : 'ok'));
    const r = await edit({ title: 'Mine 2' });
    check('Google says yes and keeps something else: not called saved', [r.ok, r.reason], [false, 'unknown']);
  }
  for (const [name, more, req, want] of [
    ['somebody else’s', { organizer: { email: 'ann@example.com' } }, {}, /organizer/],
    ['a series', { recurrence: ['RRULE:FREQ=WEEKLY'] }, {}, /one date/],
    ['an all-day event', { start: { date: '2030-01-01' }, end: { date: '2030-01-02' } }, {}, /Google Calendar/],
    ['out of office', { eventType: 'outOfOffice' }, {}, /Google Calendar/],
    ['not the whole guest list', { attendeesOmitted: true }, {}, /whole guest list/],
    ['over', { start: { dateTime: iso(NOW - 2 * HOUR) }, end: { dateTime: iso(NOW - HOUR) } }, {}, /over/],
    ['cancelled', { status: 'cancelled' }, {}, /any more/],
    ['no title', {}, { title: ' ' }, /title/],
    ['an end before its start', {}, { title: undefined, time: { start: iso(T0), end: iso(T0 - HOUR) } }, /end after/],
    ['a guest without an address', {}, { title: undefined, add: ['carl'] }, /email address/],
    ['a calendar of somebody else’s', {}, { calendarId: 'colleague@example.com' }, /you own/],
  ]) {
    const { G, edit } = await own(more);
    const r = await edit({ title: 'X', ...req });
    check(`not changed: ${name}`, [r.ok, want.test(r.message), G.writes.length], [false, true, 0]);
  }
  {
    const room = { email: 'r1@resource.calendar.google.com', displayName: 'Room 1', resource: true, responseStatus: 'accepted' };
    const { G, edit, at } = await own({});
    at().attendees.push(room);
    const r = await edit({ time: { start: iso(T0 + HOUR), end: iso(T0 + 2 * HOUR) } });
    const g = await edit({ remove: ['ann@example.com'] });
    check('a room is booked: not moved, but guests can change and the room stays', [r.reason, /room/.test(r.message), g.ok, at().attendees.map((a) => a.email.split('@')[0]), G.writes.length], ['refused', true, true, ['work', 'bob', 'r1'], 1]);
  }
  {
    const { G, main } = await world();
    const [, two] = G.weekly('s', 'Weekly', T0, 3);
    Object.assign(two, { organizer: { email: WORK, self: true }, attendees: [{ email: WORK, self: true, organizer: true, responseStatus: 'accepted' }, { email: 'ann@example.com', responseStatus: 'accepted' }] });
    const r = await main.editCalendarEvent({ accountId: 'work-acct', calendarId: WORK, eventId: 's_1', was: { title: 'Weekly', start: two.start.dateTime, end: two.end.dateTime }, title: 'Weekly, long', add: [], remove: [], timeZone: 'Asia/Taipei' });
    check('one date of a series: only that date', [r.ok, G.data.events.filter((e) => /^s_/.test(e.id)).map((e) => e.summary), G.series.get('s').summary], [true, ['Weekly', 'Weekly, long', 'Weekly'], 'Weekly']);
  }
  {
    const { G, edit } = await own({}, { write: { enabled: false } });
    const r = await edit({ title: 'X' });
    check('switched off: nothing is changed', [r.reason, G.writes.length], ['off', 0]);
  }
  {
    // An answer and a change in the same moment, then a fetch from before both.
    const { G, edit, reply, shown } = await own();
    const old = structuredClone(G.data.events);
    await edit({ title: 'Mine 2' }); await reply('m', 'declined');
    G.data.events.splice(0, G.data.events.length, ...old);
    const e = await shown('m');
    check('a fetch from before the change: the change and the answer both stay on screen', [e.title, e.rsvp], ['Mine 2', 'declined']);
  }
  {
    const { G, create } = await world();
    let dead = false;
    G.set((q) => { if (q.method === 'POST') { dead = true; return { lost: true }; } return dead ? 'reset' : 'ok'; });
    await create();
    G.set(() => 'ok');
    const made = G.data.events.at(-1);
    Object.assign(made.attendees.find((a) => a.email === 'ann@example.com'), { responseStatus: 'accepted', comment: 'yes!' });
    const r = await create({ title: 'Planning, longer' });
    const ann = made.attendees.find((a) => a.email === 'ann@example.com');
    check('a create tried again after a guest answered: the answer stays', [r.ok, made.summary, ann.responseStatus, ann.comment], [true, 'Planning, longer', 'accepted', 'yes!']);
  }
}

// ── the pure parts ──────────────────────────────────────────────────────
{
  const { main } = await world();
  const cals = [{ id: WORK, accountId: 'w', primary: true }, { id: 'colleague@example.com', accountId: 'w', primary: false }];
  const ev = (o = {}) => ({ id: 'x', accountId: 'w', calendarId: WORK, status: 'confirmed', rsvp: 'needsAction', title: 'T', start: new Date(NOW + HOUR).toISOString(), end: new Date(NOW + 2 * HOUR).toISOString(), attendees: [{ email: WORK, self: true, rsvp: 'needsAction' }], ...o });
  check('a colleague’s calendar shows the colleague’s answer: not the user’s to change', [main.canAnswer(ev(), cals), main.canAnswer(ev({ calendarId: 'colleague@example.com' }), cals)], [true, false]);
  check('nor an event without an invitation; one the user organizes, yes', [main.canAnswer(ev({ rsvp: null }), cals), main.canAnswer(ev({ attendees: [{ self: true, organizer: true }] }), cals)], [false, true]);
  const mine = { attendees: [{ self: true, organizer: true }, { email: 'ann@example.com' }] };
  check('“you’re the organizer”: the user’s own meeting only, not a colleague’s, nor an invitation',
    [main.organizes(ev(mine), cals), main.organizes(ev({ ...mine, calendarId: 'colleague@example.com' }), cals), main.organizes(ev(), cals)], [true, false, false]);
  const list = main.unansweredInvites([
    ev({ id: 'later', start: new Date(NOW + 9 * HOUR).toISOString(), end: new Date(NOW + 10 * HOUR).toISOString() }),
    ev({ id: 's2', recurringEventId: 's', start: new Date(NOW + 30 * HOUR).toISOString(), end: new Date(NOW + 31 * HOUR).toISOString() }),
    ev({ id: 's1', recurringEventId: 's' }), ev({ id: 'past', end: new Date(NOW - 1).toISOString() }), ev({ id: 'yes', rsvp: 'accepted' }), ev({ ...mine, id: 'mine' }),
  ], cals, NOW);
  check('needs a reply: ahead of now, soonest first, a series once, not one’s own meeting', list.map((e) => e.id), ['s1', 'later']);

  const cal2 = [{ id: WORK, accountId: 'w', primary: true, accessRole: 'owner' }, { id: 'colleague@example.com', accountId: 'w', primary: false, accessRole: 'writer' }];
  const m2 = (o = {}) => ev({ title: 'Mine', ...mine, ...o });
  check('can be changed: the user’s own, with guests or none, also while it is on', [m2(), m2({ attendees: undefined }), m2({ start: new Date(NOW - HOUR).toISOString() })].map((e) => main.whyNotEdit(e, cal2, NOW)), [null, null, null]);
  check('can’t, and why', [ev(), m2({ calendarId: 'colleague@example.com' }), m2({ allDay: true }), m2({ eventType: 'focusTime' }), m2({ guestsMissing: true }), m2({ status: 'cancelled' }), m2({ end: new Date(NOW).toISOString() })].map((e) => main.whyNotEdit(e, cal2, NOW)?.split(' ').slice(0, 3).join(' ')),
    ['Only the organizer', 'yCal only changes', 'All-day events can', 'This kind of', 'Google didn’t give', 'This event was', 'This event is']);
  const same = { title: 'Mine', start: m2().start, end: m2().end, guests: ['ann@example.com'] };
  const later = new Date(NOW + 3 * HOUR).toISOString();
  check('nothing changed; a new end asks nobody again; a new start does', [same, { ...same, end: later }, { ...same, start: new Date(NOW + 1.5 * HOUR).toISOString() }].map((f) => { const x = main.editChanges(m2(), f); return [x.any, x.asksAgain]; }), [[false, false], [true, false], [true, true]]);

  const g = (email, name = null, o = {}) => ({ email, name, self: false, resource: false, ...o });
  const on = (days, ...attendees) => ev({ rsvp: 'accepted', start: new Date(NOW - days * DAY).toISOString(), attendees });
  const crowd = Array.from({ length: 40 }, (_, k) => g(`all${k}@example.com`));
  const s = main.guestSuggestions([
    on(1, g('Ann@example.com', 'Ann Lee'), g(WORK, null, { self: true })), on(2, g('ann@example.com')), on(3, ...crowd), on(4, ...crowd), on(5, ...crowd),
    on(300, g('old.friend@example.com')), on(-3, g('soon@example.com')), on(1, g('room@resource.calendar.google.com', null, { resource: true }), g(HOME)),
    { ...on(1, g('no@example.com')), rsvp: 'declined' },
  ], [WORK, HOME], new Map([['soon@example.com', 'Sue Soon']]), NOW);
  check('guests: small, recent meetings first; last the one from long ago', [s[0], s.at(-1).email].map((x) => x.email ?? x), ['ann@example.com', 'old.friend@example.com']);
  check('guests: named from the invitation, the People directory, else the address', [s[0].name, s.find((x) => x.email.startsWith('soon')).name, s.at(-1).name], ['Ann Lee', 'Sue Soon', 'Old Friend']);
  check('guests: past meetings counted', [s[0].meetings, s.find((x) => x.email.startsWith('soon')).meetings], [2, 0]);
  truthy('guests: no rooms, no accounts of the user, nobody from a declined event', !s.some((x) => /calendar\.google|home@|work@|^no@/.test(x.email)));
  check('typing: starts of either name, then anywhere', [main.matchGuests(s, 'fri', new Set())[0].email, main.matchGuests(s, 'LEE', new Set())[0].email, main.matchGuests(s, 'ann', new Set(['ann@example.com'])).length, main.matchGuests(s, '', new Set()).length], ['old.friend@example.com', 'ann@example.com', 0, 6]);
  check('a link to Google Calendar names the account', [main.asAccount('https://www.google.com/calendar/event?eid=abc', 'a+b@example.com'), main.asAccount('not a link', 'a@b.co')], ['https://www.google.com/calendar/event?eid=abc&authuser=a%2Bb%40example.com', 'not a link']);
  check('addresses', ['a@b.co', 'a.b+c@d-e.com', 'ann', 'a@b', 'a b@c.com', 'a@b.com,'].map(main.isEmail), [true, true, false, false, false, false]);
}

for (const G of all) G.close();
void TIMEOUT_MS;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
