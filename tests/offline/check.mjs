// Events must stay on the calendar when Google can't be reached.
//
//   npm run test:offline
//
// The way of being wrong is silent: a calendar that looks free because its
// events could not be fetched. The real src/main/calendar.ts against a fake
// Google (backend.mjs); ui.mjs does the same through the real window.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ACCOUNTS, buildMain, launch, newMac, settled, startGoogle } from './backend.mjs';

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
const FOR_WINDOW = { keepExpired: true };                                  // index.ts passes this for the window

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
  const cals = await again.listAllCalendars().catch((e) => e.message);
  check(`launch, ${name}: calendars from last time`, Array.isArray(cals) && cals.map((c) => c.id).sort(), G.data.calendars.map((c) => c.id).sort());
  G.set('ok');
  again.invalidateCalendarCache();
  const back = await ask(again, FORCE);
  check(`back after ${name}: clean`, [ids(back), back.failures], [ALL, []]);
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
  truthy(`one account unreachable (${name}): the Apple mirror and the watcher hear of it too`, plain.failures.length > 0);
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
  G.set((q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'));
  const r = await ask(await launch(newMac(G.base), bundle), WINDOW);
  check('never synced, one account unreachable: the other one shows', ids(r), of('work', 'oneone'));
  truthy('never synced, one account unreachable: said so', r.failures.some((f) => f.accountId === 'home-acct' && f.calendarId === null));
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
  truthy('cachedOnly: says how old they are', typeof r.syncedAt === 'number' && t - r.syncedAt > 0 && t - r.syncedAt < 60_000, String(r.syncedAt));
}
{
  // What 0.8.75 leaves behind.
  const mac = newMac(G.base);
  const row = (id, day, accountId, calendarId) => ({ id, title: id, accountId, calendarId, start: `2026-12-${day}T10:00:00`, end: `2026-12-${day}T11:00:00`, allDay: false, color: '#888', status: 'confirmed', eventType: 'default', rsvp: null });
  fs.writeFileSync(path.join(mac.userData, 'events-cache.json'), JSON.stringify({
    cachedAt: 1_797_900_000_000, timeMin: iso(12, 10), timeMax: iso(12, 25), events: [row('a', 18, 'work-acct', 'work'), row('b', 19, 'gone-acct', 'x')],
  }));
  const r = await ask(await launch(mac, bundle), { ...WINDOW, cachedOnly: true });
  check('a cache of the version before is read (not for an account that is gone)', [ids(r), r.syncedAt], [['a'], 1_797_900_000_000]);
}
{
  const mac = newMac(G.base);
  fs.writeFileSync(path.join(mac.userData, 'events-cache.json'), '{"version":2,"cals":{"x":{"ev');
  G.set('ok');
  check('a broken cache file is ignored', ids(await ask(await launch(mac, bundle), WINDOW)), ALL);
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
