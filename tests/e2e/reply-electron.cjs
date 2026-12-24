// A reply that is shown as given, and the window or the app goes away: does
// the REAL Electron app hand it to main (window closed, reloaded, quit)?
// What main then does with it is tests/calendar-write/check.mjs's. Here every
// send is refused (demo data, writing off): that it was tried is the point.
// Isolated like intents-electron.cjs (launch.cjs); nothing talks to Google.
//
//   PUPPETEER_MODULE=/abs/path/to/puppeteer-core node tests/e2e/reply-electron.cjs
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { prepare, launch, sleep } = require('./launch.cjs');

let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
};
const tried = (app) => app.logs.join('').split('calendar write failed').length - 1;
const wait = (page, id) => page.evaluate((x) => window.ycal.calendarReplyWaits({ accountId: 'a', eventId: x, answer: 'accepted', note: '', event: { id: x, accountId: 'a', calendarId: 'c', title: x, rsvp: 'needsAction' } }), id);

(async () => {
  for (const [name, leave] of [
    ['reloaded', (app) => app.page.reload()],
    ['window closed', (app) => app.page.close()],
    ['quit', (app) => { process.kill(app.pid, 'SIGTERM'); }],
  ]) {
    const env = prepare(process.env.YCAL_E2E_ROOT || '/private/tmp/ycal-e2e-reply');
    const app = await launch(env);
    const box = path.join(env.userData, 'reply-outbox.json');
    const kept = () => (fs.existsSync(box) ? JSON.parse(fs.readFileSync(box, 'utf8')).map((r) => r.eventId) : []);
    let gone = false;
    app.proc.on('exit', () => { gone = true; });
    try {
      await wait(app.page, 'one');
      await sleep(300);
      check(`${name}: before, on disk and not sent`, [kept(), tried(app)], [['one'], 0]);
      await leave(app);
      await sleep(2500);
      check(`${name}: main sent it by itself, once, and keeps what failed`, [tried(app), kept()], [1, ['one']]);
      check(`${name}: the app is ${name === 'quit' ? 'gone' : 'still there'}`, gone, name === 'quit');
    } finally { await app.kill(); }
  }
  console.log(fail ? `\n${fail} failed` : '\nall passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
