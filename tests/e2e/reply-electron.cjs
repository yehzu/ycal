// A reply is on its way, and the window or the app goes away: does the REAL
// Electron app notice (window closed, reloaded, quit), wait before it quits,
// and still quit? What becomes of the reply is tests/calendar-write/check.mjs's.
// Here every send is refused (demo data, writing off), after a second and a
// half that is put into a copy of the built app. Isolated like
// intents-electron.cjs (launch.cjs); nothing talks to Google.
//
//   PUPPETEER_MODULE=/abs/path/to/puppeteer-core node tests/e2e/reply-electron.cjs
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { prepare, launch, sleep, REPO } = require('./launch.cjs');

let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
};
const tried = (app) => app.logs.join('').split('calendar write failed').length - 1;
const send = (page, id) => page.evaluate((x) => { void window.ycal.calendarReply({ accountId: 'a', eventId: x, answer: 'accepted', note: '', event: { id: x, accountId: 'a', calendarId: 'c', title: x, rsvp: 'needsAction' } }); }, id);
const SLOW_MS = 1500;
/** The built app, with a slow answer to every write. */
function slowApp(root) {
  const app = path.join(root, 'app');
  fs.cpSync(path.join(REPO, 'out'), path.join(app, 'out'), { recursive: true });
  for (const d of ['node_modules', 'build']) fs.symlinkSync(path.join(REPO, d), path.join(app, d));
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(app, 'package.json'));
  const main = path.join(app, 'out/main/index.js');
  const src = fs.readFileSync(main, 'utf8');
  const cut = src.replace('async function allowed(accountId) {', `async function allowed(accountId) {\n  await new Promise((r) => setTimeout(r, ${SLOW_MS}));`);
  if (cut === src) throw new Error('allowed() not found in the built app');
  fs.writeFileSync(main, cut);
  return app;
}

(async () => {
  for (const [name, leave] of [
    ['reloaded', (app) => app.page.reload()],
    ['window closed', (app) => app.page.close()],
    ['quit', (app) => { process.kill(app.pid, 'SIGTERM'); }],
  ]) {
    const env = prepare(process.env.YCAL_E2E_ROOT || '/private/tmp/ycal-e2e-reply');
    const app = await launch(env, { app: slowApp(env.root) });
    const box = path.join(env.userData, 'reply-outbox.json');
    const kept = () => (fs.existsSync(box) ? JSON.parse(fs.readFileSync(box, 'utf8')).map((r) => r.eventId) : []);
    let gone = false;
    app.proc.on('exit', () => { gone = true; });
    try {
      await send(app.page, 'one');
      await sleep(300);
      check(`${name}: on its way, on disk`, [kept(), tried(app)], [['one'], 0]);
      await leave(app);
      await sleep(500);
      check(`${name}: … and the app is still there for it`, gone, false);
      await sleep(2500);
      check(`${name}: it was tried, once, and what failed unheard is kept`, [tried(app), kept()], [1, ['one']]);
      check(`${name}: afterwards the app is ${name === 'quit' ? 'gone' : 'still there'}`, gone, name === 'quit');
    } finally { await app.kill(); }
  }
  console.log(fail ? `\n${fail} failed` : '\nall passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
