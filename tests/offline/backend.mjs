// Shared by check.mjs and ui.mjs: the REAL src/main/calendar.ts (and the real
// googleapis client) talking to a fake Google on localhost whose answers can
// be made to fail: reset connection, hang, 5xx, expired sign-in.
//
// Stubbed: electron (userData = a temp folder), tokenStore (two accounts, no
// Keychain) and auth (a real OAuth2Client whose token endpoint is the fake).
// The 10 s network timeout is shortened to TIMEOUT_MS so a hang is testable.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { loadIntentsDemo } from '../../tools/ui-harness/demo-intents.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const TIMEOUT_MS = 400;

export const ACCOUNTS = [
  { id: 'work-acct', email: 'work@example.com', name: 'Work', picture: null },
  { id: 'home-acct', email: 'home@example.com', name: 'Home', picture: null },
];
const OWNER = { work: 'work-acct', oneone: 'work-acct', personal: 'home-acct', family: 'home-acct', holidays: 'home-acct' };

// The fictional calendar's "now", so the suite gives the same answer in any
// year. The clock still ticks. YCAL_OFFLINE_REAL_CLOCK=1 leaves it alone.
const offset = process.env.YCAL_OFFLINE_REAL_CLOCK ? 0 : new Date(loadIntentsDemo().now).getTime() - Date.now();
const realNow = Date.now.bind(Date);
export const clock = { ahead: 0 };
Date.now = () => realNow() + offset + clock.ahead;

/** The harness's fictional calendar, as Google would send it. */
function seedGoogle() {
  const demo = loadIntentsDemo();
  const calendars = demo.calendars.map((c) => ({ ...c, accountId: OWNER[c.id] }));
  const events = demo.events.map((e) => ({
    calendarId: e.calendarId,
    id: e.id, summary: e.title, status: 'confirmed', eventType: e.eventType, htmlLink: 'https://calendar.google.com/',
    ...(e.recurringEventId ? { recurringEventId: e.recurringEventId } : {}),
    start: e.allDay ? { date: e.start.slice(0, 10) } : { dateTime: new Date(e.start).toISOString() },
    end: e.allDay ? { date: e.end.slice(0, 10) } : { dateTime: new Date(e.end).toISOString() },
  }));
  return { calendars, events };
}

/** `route` (tests/calendar-write) answers an events call itself: true = done. */
export async function startGoogle({ route } = {}) {
  const data = seedGoogle();
  const requests = [];
  // rule({ kind: 'token' | 'list' | 'colors' | 'events', accountId, calendarId })
  //   → 'ok' | 'reset' | 'hang' | 'invalid_grant' | <http status> | { status, reason } | { delay: ms }
  let rule = () => 'ok';
  const held = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const token = kindOf(url) === 'token'
        ? new URLSearchParams(body).get('refresh_token')
        : (req.headers.authorization ?? '').replace('Bearer access-', '');
      const kind = kindOf(url);
      const calendarId = kind === 'events' ? decodeURIComponent(url.pathname.split('/')[4]) : null;
      requests.push({ kind, accountId: token, calendarId });
      const what = rule({ kind, accountId: token, calendarId, method: req.method, path: url.pathname }) ?? 'ok';
      const send = (code, json) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (what === 'reset') { req.socket.destroy(); return; }
      if (what === 'hang') { held.add(req.socket); return; }
      if (what === 'invalid_grant') { send(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }); return; }
      if (typeof what === 'number') { send(what, { error: { code: what, message: `HTTP ${what}` } }); return; }
      if (what.status) { if (what.delay) await new Promise((r) => setTimeout(r, what.delay)); send(what.status, { error: { code: what.status, message: what.reason, errors: [{ reason: what.reason }] } }); return; }
      if (what.delay) await new Promise((r) => setTimeout(r, what.delay));
      if (kind === 'token') { send(200, { access_token: `access-${token}`, token_type: 'Bearer', expires_in: 3600 }); return; }
      if (kind === 'colors') { send(200, { event: {}, calendar: {} }); return; }
      if (kind === 'list') {
        send(200, { items: data.calendars.filter((c) => c.accountId === token).map((c) => ({
          id: c.id, summary: c.name, primary: c.primary, selected: true, backgroundColor: c.color, foregroundColor: '#ffffff', accessRole: c.accessRole,
        })) });
        return;
      }
      if (route?.({ method: req.method, headers: req.headers, accountId: token, calendarId, url, body, send, data, what, socket: req.socket })) return;
      const min = Date.parse(url.searchParams.get('timeMin'));
      const max = Date.parse(url.searchParams.get('timeMax'));
      const at = (d) => (d.dateTime ? Date.parse(d.dateTime) : new Date(`${d.date}T00:00:00`).getTime());
      const found = structuredClone(data.events.filter((e) => e.calendarId === calendarId && e.status !== 'cancelled' && at(e.end) > min && at(e.start) < max));
      if (what.late) await new Promise((r) => setTimeout(r, what.late));     // read now, answered later
      send(200, { items: found });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, data, requests,
    set(next) { rule = typeof next === 'function' ? next : () => next; },
    close() { for (const s of held) s.destroy(); server.closeAllConnections(); server.close(); },
  };
}
const kindOf = (url) => (url.pathname === '/token' ? 'token'
  : url.pathname.endsWith('/colors') ? 'colors'
    : url.pathname.endsWith('/calendarList') ? 'list' : 'events');

// Built inside node_modules so the external `googleapis` import resolves.
const OUT = path.join(ROOT, 'node_modules/.cache/ycal-offline');

/** calendar.ts, plus whatever `also` exports. `extra`: more stubs, by import path. */
export async function buildMain({ also = '', extra = {} } = {}) {
  fs.mkdirSync(OUT, { recursive: true });
  const outfile = path.join(OUT, `calendar-${process.pid}.mjs`);
  // Not there yet in the versions this suite is meant to fail on.
  const snapshot = fs.existsSync(path.join(ROOT, 'src/shared/eventsSnapshot.ts')) ? "export * from '@shared/eventsSnapshot';" : '';
  const stubs = {
    // Each launch holds on to its own Mac: a late write must not land on the next one's disk.
    electron: 'const o = globalThis.__offline; export const app = { isPackaged: true, getPath: () => o.userData };',
    './tokenStore': 'const o = globalThis.__offline; export const listAccounts = () => o.accounts; export const getAccount = (id) => listAccounts().find((a) => a.id === id) ?? null;',
    './auth': `import { google } from 'googleapis';
      const o = globalThis.__offline;
      export const authClientForAccount = (a) => {
        if (!o.clients.has(a.id)) {
          const c = new google.auth.OAuth2({ clientId: 'x', clientSecret: 'x', endpoints: { oauth2TokenUrl: o.base + '/token' } });
          c.setCredentials({ refresh_token: a.id });
          // googleapis ignores a global rootUrl: send every call to the fake here, so none can reach Google.
          const request = c.request.bind(c);
          c.request = (opts) => request({ ...opts, url: String(opts.url).replace(/^https:\\/\\/[^/]+/, o.base) });
          o.clients.set(a.id, c);
        }
        return o.clients.get(a.id);
      };
      export const renewAuthClient = (id) => { o.clients.delete(id); };
      export const accountGrantedScopes = async (a) => (o.scopes ? o.scopes(a.id) : null);`,
    ...extra,
  };
  await esbuild.build({
    stdin: { contents: `export * from './calendar'; ${snapshot} ${also}`, resolveDir: path.join(ROOT, 'src/main'), loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', outfile, external: ['googleapis'], logLevel: 'error',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [{
      name: 'offline-stubs',
      setup(b) {
        b.onResolve({ filter: /.*/ }, (a) => (a.path in stubs ? { path: a.path, namespace: 'stub' } : undefined));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js', resolveDir: ROOT }));
        // Only shortens the wait before the write; a version without it writes at once.
        b.onLoad({ filter: /main\/calendar\.ts$/ }, (a) => ({
          contents: fs.readFileSync(a.path, 'utf8').replace('SAVE_DELAY_MS = 1000', 'SAVE_DELAY_MS = 50'), loader: 'ts',
        }));
        b.onLoad({ filter: /main\/calendarWrite\.ts$/ }, (a) => {
          const src = fs.readFileSync(a.path, 'utf8');
          let cut = src;
          for (const [a, b] of [['[1_000, 2_000, 4_000]', '[10, 20, 40]'], ['8_000, 16_000]', '80, 160]'], ['GAP_MS = 1_000', 'GAP_MS = 10']]) {
            if (!cut.includes(a)) throw new Error(`calendarWrite.ts: ${a} not found`);
            cut = cut.replace(a, b);
          }
          return { contents: cut, loader: 'ts' };
        });
        b.onLoad({ filter: /main\/replyOutbox\.ts$/ }, (a) => {
          const src = fs.readFileSync(a.path, 'utf8');
          const cut = src.replace('QUIT_WAIT_MS = 6_000', 'QUIT_WAIT_MS = 500');
          if (cut === src) throw new Error('replyOutbox.ts: QUIT_WAIT_MS not found');
          return { contents: cut, loader: 'ts' };
        });
        b.onLoad({ filter: /networkTimeout\.ts$/ }, (a) => {
          const src = fs.readFileSync(a.path, 'utf8');
          const cut = src.replace('10_000', String(TIMEOUT_MS));
          if (cut === src) throw new Error('networkTimeout.ts: 10_000 not found');
          return { contents: cut, loader: 'ts' };
        });
      },
    }],
  });
  process.on('exit', () => fs.rmSync(outfile, { force: true }));
  return pathToFileURL(outfile).href;
}

/** One Mac: a userData folder that outlives launches. */
export function newMac(base) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ycal-offline-'));
  process.on('exit', () => fs.rmSync(userData, { recursive: true, force: true }));
  return { userData, base, accounts: ACCOUNTS.map((a) => ({ ...a, refreshToken: a.id })) };
}

let launches = 0;
/** Start yCal's main side: fresh module state, fresh access tokens, same disk. */
export async function launch(mac, bundle) {
  globalThis.__offline = { ...mac, clients: new Map() };
  return import(`${bundle}?launch=${++launches}`);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Long enough for the events cache to have been written to disk. */
export const settled = () => sleep(300);
