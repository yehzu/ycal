// Which calendars a query reads from — framework-free, like tests/watch.
//
//   npm run test:targets
//
// resolveTargets is pure, so this needs no Electron, no Google and no disk.
// esbuild only supplies the `@shared/*` alias that tsconfig gives the app.
//
// The case that earns this file: `teamOoo` is a read-only role in the
// renderer's agenda and in the Apple mirror, but resolveTargets used to test
// `role === 'subscribed'` alone and kept polling colleagues' OOO feeds. The
// watcher watching a wider set than the user sees is the one divergence the
// whole module exists to prevent.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const built = await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/main/calendarTargets.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
});
const { resolveTargets, UnknownCalendarError } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

// One account, one calendar per role, plus the two `selected` states.
const CALS = [
  { accountId: 'a', id: 'mine', name: 'Mine', selected: true, accessRole: 'owner' },
  { accountId: 'a', id: 'sub', name: 'Subscribed', selected: true, accessRole: 'reader' },
  { accountId: 'a', id: 'ooo', name: 'Team OOO', selected: true, accessRole: 'reader' },
  { accountId: 'a', id: 'hol', name: 'Holidays', selected: true, accessRole: 'reader' },
  { accountId: 'a', id: 'unsel', name: 'Unselected in Google', selected: false, accessRole: 'owner' },
  { accountId: 'b', id: 'other', name: 'Other account', selected: true, accessRole: 'owner' },
];

const UI = {
  accountsActive: {},
  calVisible: {},
  calRoles: { 'a|sub': 'subscribed', 'a|ooo': 'teamOoo', 'a|hol': 'holiday' },
};

const ui = (over = {}) => ({
  ...UI, ...over,
  accountsActive: { ...UI.accountsActive, ...(over.accountsActive ?? {}) },
  calVisible: { ...UI.calVisible, ...(over.calVisible ?? {}) },
  calRoles: { ...UI.calRoles, ...(over.calRoles ?? {}) },
});

const ids = (filter, over) =>
  resolveTargets(CALS, ui(over), filter).pairs.map((p) => p.calendarId).sort();

const CASES = [
  // The regression this file was added for.
  ['team OOO is read-only, so the default set drops it',
    () => ids({}), ['mine', 'other']],
  ['--include-read-only takes subscribed AND team OOO',
    () => ids({ includeReadOnly: true }), ['mine', 'ooo', 'other', 'sub']],
  ['--include-holidays does not smuggle in the read-only roles',
    () => ids({ includeHolidays: true }), ['hol', 'mine', 'other']],
  // Visibility, which the roles sit on top of.
  ['an unticked calendar is out whatever its role',
    () => ids({}, { calVisible: { 'a|mine': false } }), ['other']],
  ["calVisible falls back to Google's `selected` when unset",
    () => ids({ includeReadOnly: true, includeHolidays: true }),
    ['hol', 'mine', 'ooo', 'other', 'sub']],
  ['ticking a Google-unselected calendar in yCal brings it back',
    () => ids({}, { calVisible: { 'a|unsel': true } }), ['mine', 'other', 'unsel']],
  ['a deactivated account takes all of its calendars with it',
    () => ids({}, { accountsActive: { a: false } }), ['other']],
  ['--account narrows before anything else runs',
    () => ids({ accountIds: ['a'] }), ['mine']],
  // Deliberate overrides.
  ["--all-calendars ignores roles but still obeys Google's `selected`",
    () => ids({ allCalendars: true }), ['hol', 'mine', 'ooo', 'other', 'sub']],
  ['an explicit --calendar wins over role and visibility both',
    () => ids({ calendarIds: ['ooo'] }, { calVisible: { 'a|ooo': false } }), ['ooo']],
  ['an unknown --calendar is refused, not silently ignored',
    () => {
      try { ids({ calendarIds: ['nope'] }); return 'no throw'; }
      catch (e) { return e instanceof UnknownCalendarError ? 'UnknownCalendarError' : String(e); }
    }, 'UnknownCalendarError'],
];

let pass = 0, fail = 0;
for (const [name, run, want] of CASES) {
  const got = run();
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log(`ok       ${name}`); }
  else {
    fail++;
    console.error(`FAIL     ${name}\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`);
  }
}
// ── which account an event belongs to (@shared/eventAccount) ─────────────
// Wrong here = a personal meeting's note in the work account's Drive.
{
  const mod = await esbuild.build({ entryPoints: [path.join(ROOT, 'src/shared/eventAccount.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  const { resolveEventAccount } = await import('data:text/javascript;base64,' + Buffer.from(mod.outputFiles[0].text).toString('base64'));
  const ACC = [{ id: 'work', email: 'me@corp.com' }, { id: 'home', email: 'me@gmail.com' }];
  const cals = (...rows) => [['work', 'primary'], ['home', 'primary'], ...rows].map(([accountId, id, accessRole = 'owner']) => ({ accountId, id, accessRole, primary: id === 'primary' }));
  // has: "account/calendar" → organizer; down: the ones that can't be asked
  const run = async (has, calendars, down = [], accounts = ACC, slow = null) => {
    const asked = [];
    const r = await resolveEventAccount({ accounts, calendars: async () => { if (!calendars) throw new Error('offline'); return calendars; },
      get: async (a, c) => { const k = `${a}/${c}`; asked.push(k); if (k === slow) await new Promise((ok) => setTimeout(ok, 5)); if (down.includes(k)) throw new Error('timeout'); return k in has ? { organizer: has[k] } : null; } });
    return { r, asked };
  };
  const is = (name, got, want) => {
    if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`ok       ${name}`); }
    else { fail++; console.error(`FAIL     ${name}\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`); }
  };
  const shared = cals(['work', 'family', 'reader'], ['home', 'family', 'owner']);
  const p = await run({ 'home/primary': 'x@y.z', 'home/family': 'x@y.z' }, shared);
  is('event account: on a primary calendar → that account, no other calendar asked', [p.r, p.asked], ['home', ['work/primary', 'home/primary']]);
  is('event account: both invited → the organizer\'s domain', (await run({ 'work/primary': 'boss@corp.com', 'home/primary': 'boss@corp.com' }, shared)).r, 'work');
  const fam = { 'work/family': 'sync@timetree', 'home/family': 'sync@timetree' };
  is('event account: only on a synced calendar shared with the work account → its owner, not the first that sees it', (await run(fam, shared)).r, 'home');
  is('…also while the other account can\'t be asked', (await run(fam, shared, ['work/primary', 'work/family'])).r, 'home');
  is('event account: seen as a reader while the owner\'s account can\'t be asked → not known, never the reader', (await run(fam, shared, ['home/family'])).r, null);
  is('…nor when that account\'s calendars could not be listed', (await run(fam, shared.filter((c) => c.accountId === 'work'))).r, null);
  is('…nor when its primary calendar failed', (await run({ 'work/family': 'a@b.c' }, shared, ['home/primary'])).r, null);
  is('event account: only one account subscribes to it → that one', (await run({ 'home/club': 'x@club.org' }, cals(['home', 'club', 'reader']))).r, 'home');
  is('event account: two readers, nothing to tell them apart → not known', (await run({ 'work/club': 'x@club.org', 'home/club': 'x@club.org' }, cals(['work', 'club', 'reader'], ['home', 'club', 'reader']))).r, null);
  const TWO = [{ id: 'g1', email: 'me@gmail.com' }, { id: 'g2', email: 'me2@gmail.com' }], club = [['g1', 'primary'], ['g2', 'primary'], ['g1', 'club', 'reader'], ['g2', 'club', 'reader']].map(([accountId, id, accessRole = 'owner']) => ({ accountId, id, accessRole, primary: id === 'primary' }));
  const seen = { 'g1/club': 'host@gmail.com', 'g2/club': 'host@gmail.com' };
  is('…two accounts of the organizer\'s own domain → not known either, whichever answers first', [(await run(seen, club, [], TWO, 'g1/club')).r, (await run(seen, club, [], TWO, 'g2/club')).r], [null, null]);
  is('…one of two readers in the organizer\'s domain → that one', (await run({ 'work/club': 'x@corp.com', 'home/club': 'x@corp.com' }, cals(['work', 'club', 'reader'], ['home', 'club', 'reader']))).r, 'work');
  is('event account: nowhere / offline → not known', [(await run({}, shared)).r, (await run({}, null)).r], [null, null]);
  const many = cals(...Array.from({ length: 40 }, (_, i) => ['home', `c${i}`, 'owner']));
  is('event account: every calendar is looked at', (await run({ 'home/c39': 'x@y.z' }, many)).r, 'home');
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
