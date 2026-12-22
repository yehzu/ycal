// Events must stay on the calendar when Google can't be reached.
//
//   npm run test:offline
//
// The way of being wrong is silent: a calendar that looks free because its
// events could not be fetched. The real src/main/calendar.ts against a fake
// Google (backend.mjs); ui.mjs does the same through the real window.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ACCOUNTS, TIMEOUT_MS, buildMain, clock, launch, newMac, settled, startGoogle } from './backend.mjs';

let pass = 0;
let fail = 0;
const truthy = (name, cond, detail = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `\n       ${detail}`}`);
};
const check = (name, got, want) => truthy(name, JSON.stringify(got) === JSON.stringify(want), `got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
console.error = () => {}; console.warn = () => {};

const iso = (m, d, y = 2026) => new Date(y, m - 1, d).toISOString();
const WINDOW = { timeMin: iso(9, 8), timeMax: iso(4, 20, 2027) };        // what the window asks for in December
const FORCE = { ...WINDOW, force: true };
const FOR_WINDOW = { keep: 'events' };                                    // what the window and the menu bar pass

const G = await startGoogle();
const bundle = await buildMain();
const ids = (r) => (r.error ? `threw: ${r.error}` : r.events.map((e) => e.id).sort());
const ask = async (main, req, opts = FOR_WINDOW) => {
  try { return await main.listEvents(req, opts); } catch (e) { return { error: e.message, events: [], failures: [] }; }
};
const ALL = G.data.events.map((e) => e.id).sort();
const of = (...cals) => G.data.events.filter((e) => cals.includes(e.calendarId)).map((e) => e.id).sort();

/** A Mac that synced once and was quit. */
async function syncedMac() {
  G.set('ok');
  const mac = newMac(G.base);
  const main = await launch(mac, bundle);
  const r = await ask(main, WINDOW);
  if (JSON.stringify(ids(r)) !== JSON.stringify(ALL)) throw new Error('fixture: first sync incomplete');
  await settled();
  return { mac, main };
}

// ── every request fails ─────────────────────────────────────────────────
for (const [name, how] of [['connection reset', 'reset'], ['timeout', 'hang'], ['HTTP 503', 503]]) {
  const { mac, main } = await syncedMac();
  G.set(how);
  const refreshed = await ask(main, FORCE);
  check(`refresh, ${name}: events stay`, ids(refreshed), ALL);
  truthy(`refresh, ${name}: reported as failed`, refreshed.failures.length > 0);
  const again = await launch(mac, bundle);
  const r = await ask(again, WINDOW);
  check(`launch, ${name}: events from last time`, ids(r), ALL);
  truthy(`launch, ${name}: reported as failed`, r.failures.length > 0);
  const cals = await again.listAllCalendars(FOR_WINDOW).catch((e) => e.message);
  check(`launch, ${name}: calendars from last time`, Array.isArray(cals) && cals.map((c) => c.id).sort(), G.data.calendars.map((c) => c.id).sort());
  G.set('ok');
  const back = await ask(again, FORCE);                                   // Retry, seconds later
  check(`back after ${name}: clean`, [ids(back), back.failures], [ALL, []]);
}

// ── an account nobody asked about ───────────────────────────────────────
{
  const { mac } = await syncedMac();
  G.set((q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'));
  const main = await launch(mac, bundle);
  const from = (r) => r.failures.map((f) => f.accountId);
  for (const keep of ['calendars', 'events']) {
    const work = await ask(main, { ...WINDOW, calendarIds: ['work'] }, { keep });
    check(`only a work calendar asked for (${keep}): the other account's trouble is not in it`, [ids(work), from(work)], [of('work'), []]);
    check(`… one of its calendars asked for too (${keep}): it is`, from(await ask(main, { ...WINDOW, calendarIds: ['work', 'family'] }, { keep })), ['home-acct']);
  }
  const fresh = await launch(newMac(G.base), bundle);
  check('an account whose calendars nobody has seen is always reported', from(await ask(fresh, { ...WINDOW, calendarIds: ['work'] }, { keep: 'calendars' })), ['home-acct']);
}

// ── a smaller question must not shrink what is kept ─────────────────────
{
  const { mac, main } = await syncedMac();
  await ask(main, { timeMin: iso(12, 17), timeMax: iso(12, 19), calendarIds: ['work'] }, {});   // menu bar / `ycal watch`
  await settled();
  G.set('reset');
  check('launch offline after a narrow query: the whole range is still there', ids(await ask(await launch(mac, bundle), WINDOW)), ALL);
}

{
  // … nor cost a write each time: the watcher asks every minute.
  const { mac, main } = await syncedMac();
  const file = path.join(mac.userData, 'events-cache.json');
  const narrow = { timeMin: iso(12, 14), timeMax: iso(12, 19), force: true };
  const at = fs.statSync(file).mtimeMs;
  for (const req of [narrow, FORCE, narrow, FORCE]) { await ask(main, req); await settled(); }
  truthy('nothing changed: the file is not written again', fs.statSync(file).mtimeMs === at);
}

// ── one account ─────────────────────────────────────────────────────────
for (const [name, how] of [['reset', 'reset'], ['timeout', 'hang']]) {
  const { mac } = await syncedMac();
  G.set((q) => (q.accountId === 'home-acct' ? how : 'ok'));
  const main = await launch(mac, bundle);
  const r = await ask(main, WINDOW);
  check(`one account unreachable (${name}): its events stay`, ids(r), ALL);
  truthy(`one account unreachable (${name}): reported, for that account only`,
    r.failures.length > 0 && r.failures.every((f) => f.accountId === 'home-acct'), JSON.stringify(r.failures));
  const plain = await ask(main, WINDOW, {});
  check(`one account unreachable (${name}): whoever acts on events is told, and gets none of the old ones`,
    [ids(plain), plain.failures.map((f) => f.accountId)], [of('work', 'oneone'), ['home-acct']]);
  const compare = await ask(main, WINDOW, { keep: 'calendars' });
  truthy(`one account unreachable (${name}): the Apple mirror and the watcher still see its calendars, without events`,
    (await main.listAllCalendars({ keep: 'calendars' })).some((c) => c.id === 'family')
    && compare.failures.length > 0 && !ids(compare).includes('dinner'));
}
{
  const { mac } = await syncedMac();
  G.set((q) => (q.kind === 'token' && q.accountId === 'home-acct' ? 'invalid_grant' : 'ok'));
  const main = await launch(mac, bundle);
  const r = await ask(main, WINDOW);
  check('sign-in expired: its events stay in the window', ids(r), ALL);
  truthy('sign-in expired: the window is told to reconnect', r.failures.some((f) => f.needsReauth && f.accountId === 'home-acct'), JSON.stringify(r.failures));
  const plain = await ask(main, WINDOW, {});
  check('sign-in expired: the others go on without that account, as before', [ids(plain), plain.failures], [of('work', 'oneone'), []]);
}
{
  const { mac } = await syncedMac();
  G.set('reset');
  const r = await ask(await launch(mac, bundle), WINDOW, {});
  truthy('nobody answers: whoever acts on events gets an error, as before', !!r.error && r.events.length === 0);
}
{
  G.set((q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'));
  const r = await ask(await launch(newMac(G.base), bundle), WINDOW);
  check('never synced, one account unreachable: the other one shows', ids(r), of('work', 'oneone'));
  truthy('never synced, one account unreachable: said so', r.failures.some((f) => f.accountId === 'home-acct' && f.calendarId === null));
}

{
  // A recording waits for this answer: one timeout, not one per question.
  const { mac } = await syncedMac();
  G.set('hang');
  const main = await launch(mac, bundle);
  const t = performance.now();
  const r = await ask(main, WINDOW);
  const ms = Math.round(performance.now() - t);
  truthy('a dead network costs one timeout, then the last known events', ms < 2 * TIMEOUT_MS && r.events.length === ALL.length, `${ms} ms, ${r.events.length} events`);
}

// ── one calendar ────────────────────────────────────────────────────────
{
  const { main } = await syncedMac();
  const kept = G.data.events;
  // Meanwhile at Google: a Work meeting is deleted, another moved, one added.
  G.data.events = kept.filter((e) => e.id !== 'metrics').map((e) => (e.id === 'evalh'
    ? { ...e, start: { dateTime: new Date(2026, 11, 23, 9).toISOString() }, end: { dateTime: new Date(2026, 11, 23, 10).toISOString() } } : e))
    .concat([{ calendarId: 'work', id: 'new1', summary: 'New', status: 'confirmed', start: { dateTime: new Date(2026, 11, 24, 9).toISOString() }, end: { dateTime: new Date(2026, 11, 24, 10).toISOString() } }]);
  G.set((q) => (q.calendarId === 'family' ? 503 : 'ok'));
  const other = { timeMin: iso(10, 8), timeMax: iso(5, 20, 2027) };       // the user went one month on
  const r = await ask(main, other);
  check('one calendar fails: it keeps its events, the others are up to date',
    ids(r), ALL.filter((x) => x !== 'metrics').concat('new1').sort());
  check('one calendar fails: only that one is reported', r.failures.map((f) => f.calendarId), ['family']);
  truthy('a moved event is in one place only', r.events.filter((e) => e.id === 'evalh').length === 1
    && r.events.find((e) => e.id === 'evalh').start === new Date(2026, 11, 23, 9).toISOString());
  check('one calendar fails: the recorder and the CLI get none of its old events',
    [ids(await ask(main, FORCE, {})).includes('dinner'), ids(await ask(main, FORCE, { keep: 'calendars' })).includes('dinner')], [false, false]);
  const same = await ask(main, { ...FORCE });
  truthy('one calendar fails, same range: a deleted event does not linger', !ids(same).includes('metrics'), ids(same).join());
  G.data.events = kept;
}

// ── what must NOT stay ──────────────────────────────────────────────────
{
  const { mac, main } = await syncedMac();
  const cals = G.data.calendars;
  G.data.calendars = cals.filter((c) => c.id !== 'family');
  main.invalidateCalendarCache();
  await ask(main, FORCE);
  await settled();
  G.set('reset');
  check('a calendar removed at Google is gone, also offline', ids(await ask(await launch(mac, bundle), WINDOW)),
    of('work', 'oneone', 'personal', 'holidays'));
  G.data.calendars = cals;
}
{
  const { mac, main } = await syncedMac();
  G.set({ delay: 100 });
  const late = ask(main, FORCE);                                          // a fetch still on its way …
  await new Promise((r) => setTimeout(r, 30));
  mac.accounts = mac.accounts.filter((a) => a.id !== 'home-acct');         // … when the account is removed
  globalThis.__offline.accounts = mac.accounts;
  main.forgetAccountEvents?.('home-acct');
  await late;
  await settled();
  const disk = fs.readFileSync(path.join(mac.userData, 'events-cache.json'), 'utf8');
  truthy('a removed account leaves nothing on disk', !disk.includes('Family dinner') && !disk.includes('home-acct'));
  G.set('reset');
  check('a removed account is gone offline', ids(await ask(await launch(mac, bundle), WINDOW)), of('work', 'oneone'));
}

// ── the copy on disk ────────────────────────────────────────────────────
{
  const { mac } = await syncedMac();
  G.set('hang');
  const main = await launch(mac, bundle);
  const before = G.requests.length;
  const t = Date.now();
  const r = await ask(main, { ...WINDOW, cachedOnly: true });
  check('cachedOnly: last known events, no request', [ids(r), G.requests.length - before], [ALL, 0]);
  truthy('cachedOnly: at once', Date.now() - t < 200);
  const c = main.coverageOf?.(r.read, Date.parse(WINDOW.timeMin), Date.parse(WINDOW.timeMax));
  truthy('cachedOnly: says how old they are', c && c.missing.length === 0 && t - c.syncedAt > 0 && t - c.syncedAt < 60_000, JSON.stringify(c));
}
{
  // What 0.8.75 leaves behind.
  const mac = newMac(G.base);
  const row = (id, day, accountId, calendarId) => ({ id, title: id, accountId, calendarId, start: `2026-12-${day}T10:00:00`, end: `2026-12-${day}T11:00:00`, allDay: false, color: '#888', status: 'confirmed', eventType: 'default', rsvp: null });
  fs.writeFileSync(path.join(mac.userData, 'events-cache.json'), JSON.stringify({
    cachedAt: 1_797_900_000_000, timeMin: iso(12, 10), timeMax: iso(12, 25), events: [row('a', 18, 'work-acct', 'work'), row('b', 19, 'gone-acct', 'x')],
  }));
  const r = await ask(await launch(mac, bundle), { ...WINDOW, cachedOnly: true });
  check('a cache of the version before is read (not for an account that is gone)', [ids(r), r.read?.[0]?.spans[0].at], [['a'], 1_797_900_000_000]);
}
{
  const mac = newMac(G.base);
  fs.writeFileSync(path.join(mac.userData, 'events-cache.json'), '{"version":2,"cals":{"x":{"ev');
  G.set('ok');
  check('a broken cache file is ignored', ids(await ask(await launch(mac, bundle), WINDOW)), ALL);
}

// ── how old is what the screen shows ────────────────────────────────────
const DEC = [Date.parse(iso(11, 29)), Date.parse(iso(1, 3, 2027))];         // December's month grid
const DAY = 24 * 60 * 60 * 1000;
const covered = async (main, [min, max] = DEC, req = WINDOW) => {
  const r = await ask(main, { ...req, cachedOnly: true });
  return main.coverageOf?.(r.read ?? [], min, max) ?? {};
};
{
  const { main } = await syncedMac();                                      // read once …
  clock.ahead = 22 * DAY;
  const at = Date.now();
  const next = { timeMin: iso(10, 8), timeMax: iso(5, 20, 2027), force: true };
  await ask(main, next);                                                  // … and three weeks later, one month further
  G.set('reset');
  const c = await covered(main, DEC, next);
  truthy('a range read again is as new as the last time, not the first', c.syncedAt >= at && c.missing.length === 0, JSON.stringify([c, at]));
  const both = await covered(main, [Date.parse(iso(9, 20)), DEC[1]]);
  truthy('days only the first one read keep its time', both.syncedAt < at - 21 * DAY && both.missing.length === 0, JSON.stringify([both, at]));
  clock.ahead = 0;
}
{
  const { mac, main } = await syncedMac();
  const first = Date.now();
  // Three days with the window closed: the recorder and the menu bar go on
  // asking for a few hours around the present, which slides along.
  clock.ahead = 3 * DAY;
  for (let i = 0; i < 60; i++) {
    clock.ahead += 60_000;
    await ask(main, { timeMin: new Date(Date.now() - 5 * 60_000).toISOString(), timeMax: new Date(Date.now() + 4 * 3600_000).toISOString(), force: true }, {});
  }
  G.set('reset');
  const c = await covered(main);
  truthy('small sliding reads do not make the month look new', c.syncedAt <= first && first - c.syncedAt < 60_000 && c.missing.length === 0, JSON.stringify([c, first]));
  const today = await covered(main, [Date.now(), Date.now() + 3600_000]);
  truthy('what they did read is new', today.syncedAt > Date.now() - 5 * 60_000, JSON.stringify([today, Date.now()]));
  const r = await ask(main, { ...WINDOW, cachedOnly: true });
  truthy('and the list of ranges stays short', r.read?.every((x) => x.spans.length <= 40));
  await settled();
  const back = await covered(await launch(mac, bundle));
  truthy('the same after a relaunch', back.syncedAt <= first && back.missing.length === 0, JSON.stringify([back, first]));
  clock.ahead = 0;
}
{
  G.set('ok');
  const main = await launch(newMac(G.base), bundle);
  await ask(main, { timeMin: iso(12, 14), timeMax: iso(12, 19) }, {});
  G.set('reset');
  check('days never read are told apart from free ones', (await covered(main)).missing,
    [{ min: DEC[0], max: Date.parse(iso(12, 14)) }, { min: Date.parse(iso(12, 19)), max: DEC[1] }]);
  const none = await covered(await launch(newMac(G.base), bundle));
  check('nothing ever read: all of it is', [none.syncedAt, none.missing], [null, [{ min: DEC[0], max: DEC[1] }]]);
}
{
  const { main } = await syncedMac();
  const s = main.emptySnapshot?.();
  const now = Date.now();
  if (s) main.putEvents(s, 'a', 'c', now - 900 * DAY, now + 900 * DAY, [], now);
  const kept = s && main.parseSnapshot(main.serializeSnapshot(s, now)).cals['a|c'].spans;
  check('days the file leaves out read as never read', kept?.map((x) => [x.min, x.max]), [[now - 400 * DAY, now + 400 * DAY]]);
}

// ── whose note is it: an account that can't be asked is still no answer ──
{
  const { mac } = await syncedMac();
  const main = await launch(mac, bundle);
  G.set('reset');
  check('findEventAccount offline: not known', await main.findEventAccount('dinner'), null);
}

G.close();
console.log(`\n${pass} passed, ${fail} failed (${ACCOUNTS.length} accounts, ${ALL.length} events)`);
process.exit(fail ? 1 : 0);
