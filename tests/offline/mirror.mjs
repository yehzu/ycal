// The Apple Calendar mirror on a bad network: the real appleCalendar.ts on the
// real calendar.ts, the fake Google behind it, and in place of the Swift helper
// one that only writes down what it was given. Its way of being wrong is
// deleting from Apple Calendar what could not be read, or not syncing at all.
import { buildMain, launch, newMac, sleep, startGoogle } from './backend.mjs';

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
};
console.error = () => {}; console.warn = () => {};

const G = await startGoogle();
const ui = globalThis.__mirrorUi = { accountsActive: {}, calVisible: {}, calRoles: {} };
globalThis.__mirrored = [];
const bundle = await buildMain({
  also: "export { syncAppleCalendarMirror } from './appleCalendar';",
  extra: {
    electron: "const o = globalThis.__offline; export const app = { isPackaged: false, getAppPath: () => '/nowhere', getPath: () => o.userData }; export const BrowserWindow = {};",
    './settings': 'export const getUiSettings = () => globalThis.__mirrorUi;',
    './device': 'export const getAppleMirrorEnabled = () => true, getAppleMirrorSourceId = () => "icloud", setAppleMirrorEnabled = () => {}, setAppleMirrorSourceId = () => {};',
    'node:child_process': `import { readFileSync } from 'node:fs';
      export const execFile = (bin, args, opts, done) => { globalThis.__mirrored.push(JSON.parse(readFileSync(args[2], 'utf8')).events); done(null, { stdout: '{}' }); };`,
  },
});
const soon = (h) => { const d = new Date(Date.now()); d.setDate(d.getDate() + 1); d.setHours(h, 0, 0, 0); return { dateTime: d.toISOString() }; };
G.data.events = [['standup', 'work', 9], ['dinner', 'family', 18]].map(([id, calendarId, h]) => ({ id, calendarId, summary: id, status: 'confirmed', start: soon(h), end: soon(h + 1) }));

/** What the helper was told to mirror; 'stopped' if it was not run. */
async function mirrored(main) {
  globalThis.__mirrored.length = 0;
  try { await main.syncAppleCalendarMirror('icloud'); } catch (e) { return /could not fully refresh/.test(e.message) ? 'stopped' : e.message; }
  return globalThis.__mirrored[0].map((e) => e.title).sort();
}
const homeDown = (q) => (q.accountId === 'home-acct' ? 'reset' : 'ok');

{
  G.set('ok');
  const mac = newMac(G.base);
  check('online: both accounts', await mirrored(await launch(mac, bundle)), ['dinner', 'standup']);
  await sleep(300);
  G.set(homeDown);
  check('a mirrored account is unreachable: nothing is touched', await mirrored(await launch(mac, bundle)), 'stopped');
  Object.assign(ui.calVisible, { 'home-acct|family': false, 'home-acct|personal': false, 'home-acct|holidays': false });
  check('… none of its calendars is mirrored: the rest goes on', await mirrored(await launch(mac, bundle)), ['standup']);
  ui.calVisible = {};
}
{
  G.set(homeDown);
  const mac = newMac(G.base);
  check('an account never seen yet: nothing is touched', await mirrored(await launch(mac, bundle)), 'stopped');
  ui.accountsActive = { 'home-acct': false };
  check('… switched off in yCal: the rest goes on', await mirrored(await launch(mac, bundle)), ['standup']);
}
G.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
