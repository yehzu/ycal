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
import { ROOT, TIMEOUT_MS, launch, newMac, sleep } from '../offline/backend.mjs';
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
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await sleep(50); };
const answers = (G, n) => Array.from({ length: n }, (_, k) => G.mine(`s_${k}`).responseStatus[0]).join('');
/** Its own Google and Mac each time. */
async function world(o = {}) {
  const G = await writableGoogle();
  all.push(G);
  const main = await launch({ ...newMac(G.base), write: { enabled: true }, scopes: () => [SCOPE], ...o }, bundle);
  await main.listEvents(RANGE, { keep: 'events' });
  G.requests.length = 0;
  const reply = (eventId, answer, scope = 'this', note, resume) => main.replyToInvite({ accountId: 'work-acct', eventId, answer, scope, note, resume });
  const create = (more = {}) => main.createCalendarEvent({ requestId: 'r1', accountId: 'work-acct', calendarId: WORK, title: 'Planning', start: new Date(T0).toISOString(), end: new Date(T0 + HOUR).toISOString(), timeZone: 'Asia/Taipei', guests: ['ann@example.com', 'Bob@Example.com'], ...more });
  const shown = async (id, opts = RANGE) => (await main.listEvents(opts, { keep: 'events' })).events.find((e) => e.id === id);
  return { G, main, reply, create, shown };
}

// ── off ─────────────────────────────────────────────────────────────────
for (const [name, write] of [['never set', undefined], ['off', { enabled: false }]]) {
  const { G, reply, create, main } = await world({ write });
  G.invite('a', 'Review', T0);
  G.requests.length = 0;
  const r = [await reply('a', 'accepted'), await reply('a', 'accepted', 'following'), await create()];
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
  const r = await reply('a', 'tentative', 'this', '  Might be late ');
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

// ── this and following ──────────────────────────────────────────────────
{
  const { G, reply, shown } = await world();
  G.weekly('s', 'Weekly', T0, 10);
  const r = await reply('s_0', 'accepted', 'following', 'Glad to');
  check('a new series from its first date: answered as a whole, the organizer told once', G.writes.map((x) => [x.eventId, x.sendUpdates]), [['s', 'all']]);
  check('… every date', [r.ok, r.events.length, r.until, G.data.events.filter((e) => e.recurringEventId === 's').every((e) => G.mine(e.id).responseStatus === 'accepted')], [true, 10, undefined, true]);
  check('… and on screen', (await shown('s_3')).rsvp, 'accepted');
}
{
  const { G, reply, shown } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  await reply('s_2', 'declined', 'this', 'On leave');
  await reply('s_4', 'tentative');
  G.writes.length = 0;
  const r = await reply('s_0', 'accepted', 'following', 'Glad to');
  // Google says yes for every date; what was answered by itself is put back.
  check('two dates answered by themselves, then Yes to the series: those are as they were, notes too', [r.ok, answers(G, 6), G.mine('s_2').comment, G.mine('s_4').comment || '', G.mine('s_3').comment], [true, 'aadata', 'On leave', '', 'Glad to']);
  check('… the organizer is told once', G.writes.map((x) => [x.eventId, x.sendUpdates]).sort(), [['s', 'all'], ['s_2', 'none'], ['s_4', 'none']]);
  check('… they are counted, and on screen as they are', [r.kept, (await shown('s_2')).rsvp, (await shown('s_3')).rsvp, (await shown('s_4')).rsvp], [2, 'declined', 'accepted', 'tentative']);
  const all = await reply('s_1', 'declined', 'all');
  check('… and again when the whole series is changed to No later', [all.ok, answers(G, 6), all.kept], [true, 'ddddtd', 1]);
}
{
  // Said No to one date, and now changes just that one's mind, from there on.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  await reply('s_2', 'declined');
  const r = await reply('s_2', 'accepted', 'following');
  check('the date it is asked from is changed, whatever it had', [r.ok, answers(G, 6), r.kept], [true, 'aaaaaa', undefined]);
}
{
  // The series went through, a date's own answer could not be put back.
  const { G, reply, shown } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  await reply('s_2', 'declined', 'this', 'On leave');
  G.writes.length = 0;
  G.set((q) => (q.method === 'PATCH' && !q.path.endsWith('/s') ? 'reset' : 'ok'));
  const r = await reply('s_1', 'accepted', 'following', 'Glad to');
  check('an own answer that could not be put back: said, with its date', [r.ok, r.reason, /^Your reply went out, but it also replaced your own answer for [A-Z][a-z]+ \d+\. /.test(r.message), r.resume?.told, (await shown('s_2')).rsvp], [false, 'partial', true, true, 'accepted']);
  const still = await reply('s_1', 'accepted', 'following', 'Glad to', r.resume);
  check('… still not: said again, nothing else is sent', [still.ok, G.writes.map((x) => [x.eventId, x.sendUpdates])], [false, [['s', 'all']]]);
  G.set('ok');
  const again = await reply('s_1', 'accepted', 'following', 'Glad to', still.resume ?? r.resume);
  check('… tried again: it is No again, with its note; the organizer hears nothing twice', [again.ok, answers(G, 6), G.mine('s_2').comment, again.kept, G.writes.filter((x) => x.sendUpdates === 'all').length, (await shown('s_2')).rsvp], [true, 'aadaaa', 'On leave', 1, 1, 'declined']);
}
{
  // The same, but instead of trying again that date is answered by itself, then the rest differently.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  await reply('s_2', 'declined');
  await reply('s_4', 'declined');
  G.set((q) => (q.method === 'PATCH' && !q.path.endsWith('/s') ? 'reset' : 'ok'));
  await reply('s_0', 'accepted', 'following');
  G.set('ok');
  await reply('s_2', 'accepted');
  const r = await reply('s_0', 'tentative', 'following');
  check('a later reply puts back what is owed first, not a date answered since', [r.ok, answers(G, 6), r.kept], [true, 'ttttdt', 1]);
}
{
  // Nobody can tell whether the answer to the series went through. It did.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  await reply('s_3', 'declined');
  let down = false;
  G.set((q) => { if (down) return 'reset'; if (q.method === 'PATCH') { down = true; return { lost: true }; } return 'ok'; });
  const r = await reply('s_1', 'accepted', 'following');
  G.set('ok');
  check('the series’ answer lost on the way: can’t tell', [r.ok, r.reason, answers(G, 6)], [false, 'unknown', 'aaaaaa']);
  const again = await reply('s_1', 'accepted', 'following', '', r.resume);
  check('… tried again: the date said No to is No again', [again.ok, answers(G, 6), again.kept], [true, 'aaadaa', 1]);
}
{
  // Something is still owed, and the series gets a different answer: that one is news to the organizer.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  await reply('s_2', 'declined');
  G.set((q) => (q.method === 'PATCH' && !q.path.endsWith('/s') ? 'reset' : 'ok'));
  await reply('s_0', 'accepted', 'following');
  G.writes.length = 0;
  const r = await reply('s_0', 'tentative', 'following', 'Not sure');
  check('a new answer while something can’t be put back: not sent, and says why', [r.ok, r.reason, /^Your own answer for [A-Z][a-z]+ \d+ has to be put back first\. /.test(r.message), r.resume, G.writes.length], [false, 'refused', true, undefined, 0]);
  G.set('ok');
  const again = await reply('s_0', 'tentative', 'following', 'Not sure', r.resume);
  check('… tried again: the organizer hears of it, with the note', [again.ok, answers(G, 6), G.writes.filter((x) => x.sendUpdates === 'all').map((x) => [x.eventId, x.body.attendees[0].comment])], [true, 'ttdttt', [['s', 'Not sure']]]);
}
for (const [name, cut] of [['quit', 'hang'], ['offline, then quit', 'reset']]) {
  // The series is answered; yCal is gone before the dates' own answers are back.
  const G = await writableGoogle();
  all.push(G);
  G.weekly('s', 'Weekly', T0, 6);
  const mac = { ...newMac(G.base), write: { enabled: true }, scopes: () => [SCOPE] };
  const file = path.join(mac.userData, 'calendar-put-back.json');
  const say = (main, eventId, answer, scope = 'this', note) => main.replyToInvite({ accountId: 'work-acct', eventId, answer, scope, note });
  const first = await launch(mac, bundle);
  await say(first, 's_2', 'declined', 'this', 'On leave');
  await say(first, 's_3', 'declined');
  await say(first, 's_4', 'tentative');
  check(`${name}: nothing on disk while nothing is owed`, fs.existsSync(file), false);
  let done = false;
  G.set((q) => { if (done) return cut; if (q.method === 'PATCH') done = true; return 'ok'; });
  const half = say(first, 's_0', 'accepted', 'following');
  if (cut === 'reset') await half; else await until(() => done && G.writes.length === 4);
  check(`${name}: Google says yes for all, what is owed is on disk, for this user only`, [answers(G, 6), JSON.parse(fs.readFileSync(file, 'utf8'))[0].dates.map((d) => [d.id, d.answer, d.note]), fs.statSync(file).mode & 0o777],
    ['aaaaaa', [['s_2', 'declined', 'On leave'], ['s_3', 'declined', ''], ['s_4', 'tentative', '']], 0o600]);
  G.set('ok');
  G.mine('s_3').responseStatus = 'tentative';                                // changed since, in Google Calendar
  // Switched off in the meantime: it waits.
  mac.write = { enabled: false };
  const off = await launch(mac, bundle);
  G.writes.length = 0;
  await off.calendarWriteStatus();
  await sleep(200);
  check(`${name}: opened again with the setting off: nothing is written, it is still on disk`, [G.writes.length, fs.existsSync(file)], [0, true]);
  mac.write = { enabled: true };
  const next = await launch(mac, bundle);
  await next.calendarWriteStatus();
  await until(() => !fs.existsSync(file));
  check(`${name}: opened again: put back without mail, not a date changed since`, [answers(G, 6), G.mine('s_2').comment, G.writes.map((x) => [x.eventId, x.sendUpdates]).sort()], ['aadtta', 'On leave', [['s_2', 'none'], ['s_4', 'none']]]);
}
{
  // Being put back while the user answers that very date: the user's answer stays.
  const { G, main, reply } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  await reply('s_2', 'declined');
  G.set((q) => (q.method === 'PATCH' && !q.path.endsWith('/s') ? 'reset' : 'ok'));
  await reply('s_0', 'tentative', 'following');
  let slow = 0;
  G.set((q) => (q.method === 'PATCH' && slow++ === 0 ? { delay: 300 } : 'ok'));
  await main.calendarWriteStatus();                                           // starts putting it back, slowly (but within the timeout)
  await sleep(50);
  const r = await reply('s_2', 'accepted');
  await sleep(800);
  check('answered while it is being put back: the later answer stays', [r.ok, answers(G, 6)], [true, 'ttattt']);
}
{
  // Which dates have an answer of their own can't be asked: nothing is sent.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 6);
  G.set((q) => (/\/events$/.test(q.path) ? 'reset' : 'ok'));
  const r = await reply('s_0', 'accepted', 'following');
  check('own answers can’t be looked up: nothing written', [r.ok, r.reason, G.writes.length], [false, 'offline', 0]);
}
{
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0 - 21 * DAY, 70, (k) => (k < 2 ? 'accepted' : 'needsAction'));
  const r = await reply('s_4', 'declined', 'following', 'New project');
  const got = Array.from({ length: 70 }, (_, k) => G.mine(`s_${k}`).responseStatus);
  check('from the middle: the dates before keep their answer', got.slice(0, 4), ['accepted', 'accepted', 'needsAction', 'needsAction']);
  check('… a year of dates from there is answered, and it says until when', [got.slice(4, 57).every((x) => x === 'declined'), got.slice(57).every((x) => x === 'needsAction'), r.ok, !!r.until], [true, true, true, true]);
  check('… the organizer is told once, with the note', [G.writes.filter((x) => x.sendUpdates === 'all').map((x) => [x.eventId, x.body.attendees[0].comment]), G.writes.filter((x) => x.body.attendees[0].comment).length, G.writes.some((x) => x.eventId === 's')], [[['s_4', 'New project']], 1, false]);
}
{
  const { G, reply, shown } = await world();
  G.weekly('s', 'Weekly', T0 - 14 * DAY, 10, (k) => (k < 2 ? 'accepted' : 'needsAction'));
  let n = 0;
  G.set((q) => (q.method === 'PATCH' && ++n > 3 ? 'reset' : 'ok'));
  const r = await reply('s_2', 'accepted', 'following');
  G.set('ok');
  const done = G.data.events.filter((e) => e.recurringEventId === 's' && G.mine(e.id).responseStatus === 'accepted').length - 2;
  check('cut off half-way: says how many, shows only those', [r.ok, r.reason, r.message.startsWith(`${done} of 8 dates`), r.events.length, (await shown('s_9')).rsvp], [false, 'partial', true, done, 'needsAction']);
  const before = G.writes.length;
  const again = await reply('s_2', 'accepted', 'following', 'Glad to', r.resume);
  check('… and trying again does the rest only', [again.ok, G.writes.length - before], [true, 8 - done]);
  check('… without telling the organizer a second time', [r.resume, G.writes.filter((x) => x.sendUpdates === 'all').map((x) => x.eventId), G.writes.some((x) => x.body.attendees[0].comment)], [{ told: true, was: 'needsAction' }, ['s_2'], false]);
}
{
  // Yes to every week so far, No to one, Maybe to another, one never answered.
  const own = { 5: 'declined', 6: 'tentative', 7: 'needsAction' };
  const { G, reply, shown } = await world();
  G.weekly('s', 'Weekly', T0 - 14 * DAY, 10, (k) => own[k] ?? 'accepted');
  const answers = () => Array.from({ length: 10 }, (_, k) => G.mine(`s_${k}`).responseStatus[0]).join('');
  const r = await reply('s_3', 'tentative', 'following');
  check('from the middle: what the first date had, and the unanswered, are changed; a No of its own is kept', [r.ok, answers(), r.kept], [true, 'aaattdtttt', 1]);
  check('… that one is not written to, and shows as it is', [G.writes.some((x) => x.eventId === 's_5'), G.writes.length, (await shown('s_5')).rsvp], [false, 5, 'declined']);
}
{
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0 - 14 * DAY, 10, (k) => (k === 6 ? 'tentative' : 'accepted'));
  let n = 0;
  G.set((q) => (q.method === 'PATCH' && ++n > 2 ? 'reset' : 'ok'));
  const r = await reply('s_3', 'declined', 'following');
  G.set('ok');
  check('cut off while changing an answer: counts what is being changed', [r.reason, / of 6 dates answered/.test(r.message), r.resume], ['partial', true, { told: true, was: 'accepted' }]);
  const again = await reply('s_3', 'declined', 'following', '', r.resume);
  const answers = Array.from({ length: 10 }, (_, k) => G.mine(`s_${k}`).responseStatus[0]).join('');
  check('… trying again still knows which answer was being changed', [again.ok, answers, again.kept, G.writes.filter((x) => x.sendUpdates === 'all').length], [true, 'aaadddtddd', 1, 1]);
}
{
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0 - 14 * DAY, 10, (k) => (k < 2 ? 'accepted' : 'needsAction'));
  G.set((q) => (q.method === 'PATCH' ? { status: 403, reason: 'forbidden' } : 'ok'));
  const r = await reply('s_2', 'accepted', 'following');
  check('refused at its first date: nothing sent, nobody told', [r.ok, r.reason, !!r.resume], [false, 'refused', false]);
}
{
  // The series itself went through; listing its dates after it did not.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 10);
  let patched = false;
  G.set((q) => { if (q.method === 'PATCH') { patched = true; return 'ok'; } return patched ? 'reset' : 'ok'; });
  const r = await reply('s_0', 'accepted', 'following');
  check('the whole series answered, then cut off: it was answered', [r.ok, G.writes.map((x) => [x.eventId, x.sendUpdates])], [true, [['s', 'all']]]);
}
{
  // Google still lists the old answers right after the series was answered.
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0, 10, () => 'tentative');
  for (const e of G.data.events) if (e.recurringEventId === 's') e.stale = true;
  const r = await reply('s_0', 'accepted', 'following');
  check('dates that have not caught up: nothing more is written, nor are they called kept', [r.ok, r.kept, G.writes.length], [true, undefined, 1]);
}
{
  const { G, main, reply } = await world();
  const may = (id, answer = 'accepted') => main.canAnswerFollowing({ accountId: 'work-acct', eventId: id, answer });
  G.weekly('d', 'Daily', T0 - 10 * DAY, 200, undefined, 1);
  check('nothing answered before it, however long: offered', await may('d_10'), true);
  const r = await reply('d_10', 'accepted', 'following');
  check('… and answered as a whole: one write', [r.ok, r.until, G.writes.map((x) => [x.eventId, x.sendUpdates])], [true, undefined, [['d', 'all']]]);
}
{
  const { G, main, reply } = await world();
  const may = (id, answer) => main.canAnswerFollowing({ accountId: 'work-acct', eventId: id, answer });
  G.weekly('d', 'Daily', T0 - 10 * DAY, 200, () => 'accepted', 1);
  G.weekly('w', 'Weekly', T0 - 70 * DAY, 100, () => 'accepted');
  G.weekly('e', 'Sixty left', T0 - DAY, 61, () => 'accepted', 1);
  G.weekly('f', 'Sixty-one left', T0 - DAY, 62, () => 'accepted', 1);
  check('changing the answer mid-series: only up to 60 dates', [await may('d_10', 'declined'), await may('w_10', 'declined'), await may('e_1', 'declined'), await may('f_1', 'declined')], [false, true, true, false]);
  const r = await reply('d_10', 'declined', 'following');
  check('… main holds to that by itself, writing nothing', [r.ok, r.reason, /too many dates/.test(r.message), G.writes.length], [false, 'refused', true, 0]);
  const all = await reply('d_10', 'declined', 'all', 'Moving on');
  check('all events: one write, the organizer told once', [all.ok, G.writes.map((x) => [x.eventId, x.sendUpdates, x.body.attendees[0].comment])], [true, [['d', 'all', 'Moving on']]]);
  G.set('reset');
  check('Google can’t be asked: offered, and sending says what is wrong', await may('d_10', 'accepted'), true);
}
{
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0 - 14 * DAY, 10, (k) => (k < 2 ? 'accepted' : 'needsAction'));
  // Every third write is turned away once.
  let n = 0;
  G.set((q) => (q.method === 'PATCH' && ++n % 3 === 0 ? { status: 403, reason: 'rateLimitExceeded' } : 'ok'));
  const r = await reply('s_2', 'accepted', 'following');
  check('Google asks to slow down: waited, then all answered', [r.ok, r.events.length, G.writes.length], [true, 8, 8]);
}
for (const [name, rule, tries] of [['429 every time', 429, 4], ['403 userRateLimitExceeded every time', { status: 403, reason: 'userRateLimitExceeded' }, 4], ['the day’s quota used up', { status: 403, reason: 'quotaExceeded' }, 1]]) {
  const { G, reply } = await world();
  G.weekly('s', 'Weekly', T0 - 14 * DAY, 10, (k) => (k < 2 ? 'accepted' : 'needsAction'));
  let n = 0;
  G.set((q) => { if (q.method !== 'PATCH') return 'ok'; n++; return rule; });
  const r = await reply('s_2', 'accepted', 'following');
  check(`${name}: ${tries === 1 ? 'not tried again' : 'given up after three more tries'}`, [r.ok, r.reason, /too many requests/.test(r.message), n], [false, 'refused', true, tries]);
}
{
  const { G, reply } = await world();
  G.invite('mine', 'My own meeting', T0, 'accepted', { attendees: [{ email: WORK, self: true, organizer: true, responseStatus: 'accepted' }, { email: 'ann@example.com', responseStatus: 'accepted' }] });
  const r = await reply('mine', 'declined');
  check('an event the user organizes: main refuses, writing nothing', [r.ok, r.reason, G.writes.length], [false, 'refused', 0]);
}
{
  const { G, reply } = await world();
  G.invite('a', 'Once', T0);
  check('“following” on an event that does not repeat', [(await reply('a', 'accepted', 'following')).ok, G.writes.length], [true, 1]);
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

// ── the pure parts ──────────────────────────────────────────────────────
{
  const { main } = await world();
  const cals = [{ id: WORK, accountId: 'w', primary: true }, { id: 'colleague@example.com', accountId: 'w', primary: false }];
  const ev = (o = {}) => ({ id: 'x', accountId: 'w', calendarId: WORK, status: 'confirmed', rsvp: 'needsAction', title: 'T', start: new Date(NOW + HOUR).toISOString(), end: new Date(NOW + 2 * HOUR).toISOString(), attendees: [{ email: WORK, self: true, rsvp: 'needsAction' }], ...o });
  check('a colleague’s calendar shows the colleague’s answer: not the user’s to change', [main.canAnswer(ev(), cals), main.canAnswer(ev({ calendarId: 'colleague@example.com' }), cals)], [true, false]);
  check('nor an event without an invitation, or one the user organizes', [main.canAnswer(ev({ rsvp: null }), cals), main.canAnswer(ev({ attendees: [{ self: true, organizer: true }] }), cals)], [false, false]);
  const list = main.unansweredInvites([
    ev({ id: 'later', start: new Date(NOW + 9 * HOUR).toISOString(), end: new Date(NOW + 10 * HOUR).toISOString() }),
    ev({ id: 's2', recurringEventId: 's', start: new Date(NOW + 30 * HOUR).toISOString(), end: new Date(NOW + 31 * HOUR).toISOString() }),
    ev({ id: 's1', recurringEventId: 's' }), ev({ id: 'past', end: new Date(NOW - 1).toISOString() }), ev({ id: 'yes', rsvp: 'accepted' }),
  ], cals, NOW);
  check('needs a reply: ahead of now, soonest first, a series once', list.map((e) => e.id), ['s1', 'later']);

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
  check('addresses', ['a@b.co', 'a.b+c@d-e.com', 'ann', 'a@b', 'a b@c.com', 'a@b.com,'].map(main.isEmail), [true, true, false, false, false, false]);
}

for (const G of all) G.close();
void TIMEOUT_MS;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
