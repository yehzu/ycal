// `ycal watch` on a bad network: the real watchRunner.ts on the real
// calendar.ts, the fake Google behind it. Its way of being wrong is telling
// the user about invitations and changes that never happened.
import * as fs from 'node:fs';
import * as path from 'node:path';
process.env.YCAL_OFFLINE_REAL_CLOCK = '1';
const { buildMain, launch, newMac, sleep, startGoogle } = await import('./backend.mjs');

let pass = 0;
let fail = 0;
const truthy = (name, cond, detail = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `\n       ${detail}`}`);
};
console.error = () => {}; console.warn = () => {};

const G = await startGoogle();
const bundle = await buildMain({
  also: "export * as watch from './watchRunner';",
  extra: { './settings': 'export const getUiSettings = () => ({ accountsActive: {}, calVisible: {}, calRoles: {} });' },
});
// Invitations on both accounts, over the next days.
const at = (days, h) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(h, 0, 0, 0); return { dateTime: d.toISOString() }; };
const invite = (id, calendarId, days) => ({
  id, calendarId, summary: id, status: 'confirmed', start: at(days, 10), end: at(days, 11),
  attendees: [{ email: 'me@example.com', self: true, responseStatus: 'needsAction' }, { email: 'boss@example.com', organizer: true, responseStatus: 'accepted' }],
});
const EVENTS = [1, 2, 3, 4, 5].flatMap((d) => [invite(`work${d}`, 'work', d), invite(`family${d}`, 'family', d)]);
const until = async (cond, ms = 12_000) => { for (const end = performance.now() + ms; !cond() && performance.now() < end;) await sleep(30); return !!cond(); };

async function start(mac, filter = {}) {
  const main = await launch(mac, bundle);
  const seen = [];
  const stop = main.watch.subscribeWatch({ ...main.watch.DEFAULT_WATCH_RUNNER, pollSeconds: 0.2, filter }, (e) => seen.push(e));
  const kinds = (k) => seen.filter((e) => e.kind === k);
  return { main, seen, kinds, stop: async () => { stop(); await sleep(1500); } };
}
const baseline = (mac) => fs.existsSync(path.join(mac.userData, 'watch-state.json'));
const quiet = (w) => w.kinds('new-invite').length + w.kinds('time-changed').length + w.kinds('cancelled').length === 0;
const summary = (w) => JSON.stringify(w.seen.map((e) => [e.kind, e.id ?? e.detail]).slice(0, 14));

for (const [name, rule] of [
  ['everything is unreachable', () => 'reset'],
  ['one account is', (q) => (q.accountId === 'home-acct' ? 'reset' : 'ok')],
  ['one calendar is', (q) => (q.calendarId === 'family' ? 503 : 'ok')],
]) {
  G.data.events = [...EVENTS];
  G.set(rule);
  const mac = newMac(G.base);
  const w = await start(mac);
  await until(() => w.kinds('watch-error').length > 0);
  await sleep(600);
  truthy(`first start while ${name}: no baseline is kept, and it says so`,
    !baseline(mac) && w.kinds('watch-armed').length === 0 && w.kinds('watch-error').length > 0, summary(w));
  G.set('ok');
  w.main.invalidateCalendarCache();                    // or half a minute later
  await until(() => w.kinds('watch-armed').length > 0);
  await sleep(800);
  truthy(`… back online: armed with all ${EVENTS.length}, none announced as new`,
    w.kinds('watch-armed')[0]?.tracked === EVENTS.length && quiet(w), summary(w));
  if (name.startsWith('one account')) {
    // Now with a baseline: the account goes away and comes back.
    G.set(rule);
    w.main.invalidateCalendarCache(); w.main.invalidateEventsCache();
    const n = w.kinds('watch-error').length;
    await until(() => w.kinds('watch-error').length > n);
    G.set('ok');
    w.main.invalidateCalendarCache();
    await sleep(1200);
    truthy('an account gone for a while and back: nothing cancelled, nothing new', quiet(w) && w.kinds('watch-error').length > n, summary(w));
    G.data.events = [...EVENTS, invite('really-new', 'family', 6)];
    w.main.invalidateEventsCache();
    await until(() => w.kinds('new-invite').length > 0);
    truthy('a real invitation is still announced', w.kinds('new-invite').map((e) => e.id).join() === 'really-new', summary(w));
  }
  await w.stop();
}
for (const [name, rule, want] of [
  ['answers 404', 404, true],
  ['is not shared any more (403)', 403, true],
  ['is rate-limited (403 too)', { status: 403, reason: 'rateLimitExceeded' }, false],
]) {
  G.data.events = [...EVENTS];
  G.set((q) => (q.calendarId === 'oneone' ? rule : 'ok'));
  const w = await start(newMac(G.base));
  await until(() => w.seen.length > 0);
  await sleep(700);
  const named = w.kinds('watch-error').filter((e) => /not watched, .*1:1s/.test(e.detail));
  truthy(`first start while one calendar ${name}: ${want ? 'armed without it, and it is named once' : 'waits for it'}`,
    want ? w.kinds('watch-armed')[0]?.tracked === EVENTS.length && named.length === 1 && quiet(w)
      : w.kinds('watch-armed').length === 0 && named.length === 0, summary(w));
  if (want) {
    G.data.events = [...EVENTS, invite('really-new', 'family', 6)];
    w.main.invalidateEventsCache();
    await until(() => w.kinds('new-invite').length > 0);
    truthy('… and it does watch the others', w.kinds('new-invite').map((e) => e.id).join() === 'really-new', summary(w));
  }
  await w.stop();
}
for (const [name, rule] of [['one account is unreachable', (q) => (q.accountId === 'home-acct' ? 'reset' : 'ok')], ['everything is', () => 'reset']]) {
  // The day of the update: armed before, and the cache file is the old one,
  // which knows no calendar lists.
  G.data.events = [...EVENTS];
  G.set('ok');
  const mac = newMac(G.base);
  const w = await start(mac);
  await until(() => w.kinds('watch-armed').length > 0);
  await sleep(300);
  await w.stop();
  fs.writeFileSync(path.join(mac.userData, 'events-cache.json'), JSON.stringify({ cachedAt: Date.now(), timeMin: at(-1, 0).dateTime, timeMax: at(14, 0).dateTime, events: [] }));
  G.set(rule);
  const again = await start(mac);
  await until(() => again.kinds('watch-error').length > 1);
  G.set('ok');
  again.main.invalidateCalendarCache();
  await sleep(1200);
  truthy(`first poll after an update while ${name}: nothing comes back as new`, quiet(again) && again.kinds('watch-error').length > 1, summary(again));
  await again.stop();
}
for (const [name, filter, synced] of [
  ['calendars', { calendarIds: ['work'] }, true],
  ['accounts', { accountIds: ['work-acct'] }, true],
  ['accounts, on a Mac that never saw the other one', { accountIds: ['work-acct'] }, false],
]) {
  // Only work is watched, and it is the other account that is unreachable.
  G.data.events = [...EVENTS];
  const mac = newMac(G.base);
  if (synced) {
    G.set('ok');
    await (await launch(mac, bundle)).listEvents({ timeMin: at(-1, 0).dateTime, timeMax: at(14, 0).dateTime });
    await sleep(300);
  }
  G.set((q) => (q.accountId === 'home-acct' ? 'reset' : 'ok'));
  const w = await start(mac, filter);
  await until(() => w.seen.length > 0);
  await sleep(500);
  truthy(`only some ${name}: another account's trouble does not hold up the start`,
    w.kinds('watch-armed')[0]?.tracked === 5 && w.kinds('watch-error').length === 0 && quiet(w), summary(w));
  G.data.events = [...EVENTS.filter((e) => e.id !== 'work3'), invite('really-new', 'work', 6)];
  w.main.invalidateEventsCache();
  await until(() => w.kinds('new-invite').length + w.kinds('cancelled').length > 1);
  truthy('… nor what changes: new and cancelled are both announced',
    w.kinds('new-invite').map((e) => e.id).join() === 'really-new' && w.kinds('cancelled').map((e) => e.id).join() === 'work3', summary(w));
  await w.stop();
}
{
  // The window has an old copy of a meeting that was moved since.
  G.data.events = [...EVENTS];
  G.set('ok');
  const mac = newMac(G.base);
  const w = await start(mac);
  await until(() => w.kinds('watch-armed').length > 0);
  G.data.events = EVENTS.map((e) => (e.id === 'family2' ? { ...e, start: at(2, 15), end: at(2, 16) } : e));
  w.main.invalidateEventsCache();
  await until(() => w.kinds('time-changed').length > 0);
  await w.stop();
  const file = path.join(mac.userData, 'events-cache.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(at(2, 15).dateTime, at(2, 10).dateTime));
  G.set((q) => (q.calendarId === 'family' ? 503 : 'ok'));
  const again = await start(mac);
  await until(() => again.kinds('watch-error').length > 1);
  truthy('an older copy of a meeting is not reported as a change', quiet(again) && again.kinds('watch-error').length > 0, summary(again));
  await again.stop();
}
G.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
