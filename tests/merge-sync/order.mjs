// `ycal recordings` lists the latest MEETING first, whatever Drive wrote last.
//
//   npm run test:recordings-order
//
// The way this is wrong: correcting old transcripts makes them the newest files
// on Drive, and the 50 lines the command shows are meetings of months ago.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { CLI, USERDATA, cleanup, drive, on, reset, signed } from './macs.mjs';

let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`ok       ${name}`); } else { fail++; console.error(`FAIL     ${name}\n  got ${JSON.stringify(got)}`); } };
process.env.YCAL_CONFIG = path.join(USERDATA, 'oauth-client.json'); process.env.YCAL_DEMO_DATA = '1';   // somebody is signed in, as far as the command asks
const ycal = async (...args) => { let out = '', err = ''; const sink = (add) => new Writable({ write(c, _e, done) { add(String(c)); done(); } }); const code = await CLI.runCli(args, sink((x) => { out += x; }), sink((x) => { err += x; })); return { code, out, err }; };
const ids = async (...args) => { const r = await ycal('recordings', '--format', 'json', ...args); return r.code ? r : JSON.parse(r.out).recordings.map((x) => x.eventId).join(); };
const DAY = 86_400_000, T0 = Date.parse('2026-01-01T10:00:00+08:00');
/** The archive of a meeting `day` days on; `meta` false = its metadata never got there. */
const put = (id, day, { acct = 'acct', meta = true } = {}) => { const k = (n) => drive.key(`meet__${id}.${n}`, acct); drive.put(k('transcript.txt'), '[00:01] Me: hello\n'); if (meta) drive.put(k('meta.json'), JSON.stringify({ eventId: id, title: id, accountId: acct, uploadedAt: 'x', sizes: {}, startedAt: T0 + day * DAY })); };
const start = () => { reset(); on('A'); signed.A = ['acct', 'acct2']; fs.writeFileSync(process.env.YCAL_CONFIG, JSON.stringify({ installed: { client_id: 'x', client_secret: 'x', redirect_uris: ['http://127.0.0.1'] } })); };

start(); for (let d = 1; d <= 60; d++) put(`d${d}`, d);
const latest = Array.from({ length: 50 }, (_, i) => `d${60 - i}`).join(), was = await ids();
for (let d = 1; d <= 55; d++) drive.put(`meet__d${d}.transcript.txt`, '[00:02] Me: hello\n');   // corrected, the newest files now
const now = await ids();
check('60 meetings: the 50 latest', was === latest, was);
check('…and still those after 55 old transcripts were corrected', now === latest, now);
check('…--limit takes from the top', await ids('--limit', '3') === 'd60,d59,d58', await ids('--limit', '3'));
start(); put('b', 2, { acct: 'acct2' }); put('c', 3); put('a', 1);
check('two accounts are one list', await ids() === 'c,b,a', await ids());
start(); put('old', 1); put('new', 2); put('bare', 0, { meta: false });
check('without metadata it goes by Drive\'s time, as before', await ids() === 'bare,new,old', await ids());

cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
