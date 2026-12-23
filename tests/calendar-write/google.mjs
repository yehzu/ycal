// A fake Google that can be written to: the events part of the Calendar API
// as src/main/calendarWrite.ts uses it, on top of tests/offline/backend.mjs.
// It keeps what Google keeps apart: a series and its dates, a date changed by
// itself, the mail each write asks for. As seen at the real one (2026-12-24):
// a new answer to a series replaces the answer AND the note of every date, one
// answered by itself too; the same answer again leaves those alone.
import { buildMain, startGoogle } from '../offline/backend.mjs';

export const SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned';
export const WORK = 'work@example.com';
export const HOME = 'home@example.com';
const DAY = 86_400_000;

export async function writableGoogle() {
  const writes = [];     // { method, calendarId, eventId, sendUpdates, body }
  const series = new Map();
  const startOf = (e) => (e.start.dateTime ? Date.parse(e.start.dateTime) : Date.parse(`${e.start.date}T00:00:00Z`));
  const answerOf = (e) => e.attendees.find((a) => a.self)?.responseStatus;
  const primary = (accountId) => G.data.calendars.find((c) => c.accountId === accountId && c.primary).id;

  const route = ({ method, accountId, calendarId, url, body, send, data, what, socket }) => {
    const [, , , , , , eventId, sub] = url.pathname.split('/');
    const uid = url.searchParams.get('iCalUID');
    if (method === 'GET' && !eventId && !uid) return false;
    const cal = calendarId === 'primary' ? primary(accountId) : calendarId;
    const find = (id) => data.events.find((e) => e.id === id && e.calendarId === cal) ?? series.get(id);
    if (sub === 'instances') {
      const min = Date.parse(url.searchParams.get('timeMin') ?? 0) || 0;
      const max = Date.parse(url.searchParams.get('timeMax') ?? '') || Infinity;
      const items = data.events.filter((e) => e.recurringEventId === eventId && e.status !== 'cancelled' && startOf(e) < max && Date.parse(e.end.dateTime) > min).sort((a, b) => startOf(a) - startOf(b));
      send(200, { items: items.slice(0, Number(url.searchParams.get('maxResults') ?? 250)) });
      return true;
    }
    if (uid) {                                                                // the series, and its dates changed by themselves
      const s = series.get(uid.split('@')[0]);
      send(200, { items: s ? [s, ...data.events.filter((e) => e.recurringEventId === s.id && (e.own || answerOf(e) !== answerOf(s)))] : [] });
      return true;
    }
    if (method === 'GET') { const e = find(eventId); if (e) send(200, e); else send(404, { error: { code: 404, message: 'Not Found' } }); return true; }
    const json = JSON.parse(body || '{}');
    writes.push({ method, calendarId, eventId: eventId ?? json.id, sendUpdates: url.searchParams.get('sendUpdates'), body: json });
    let out;
    if (method === 'POST') {
      if (find(json.id)) { send(409, { error: { code: 409, message: 'The requested identifier already exists.', errors: [{ reason: 'duplicate' }] } }); return true; }
      const me = G.data.calendars.find((c) => c.id === cal);
      out = { status: 'confirmed', htmlLink: 'https://calendar.google.com/x', calendarId: cal, ...json, ...(json.attendees ? { attendees: json.attendees.map((a) => ({ responseStatus: 'needsAction', ...a, ...(a.email === EMAIL[me.accountId] && me.primary ? { self: true, organizer: true } : {}) })) } : {}) };
      data.events.push(out);
    } else {
      out = find(eventId);
      if (!out) { send(404, { error: { code: 404, message: 'Not Found' } }); return true; }
      const apply = (e) => {
        if (json.attendeesOmitted) {
          for (const a of json.attendees) { const t = e.attendees.find((x) => x.email === a.email); if (t && !what.ignore) Object.assign(t, a); }
        } else Object.assign(e, structuredClone(json));
      };
      const was = answerOf(out);
      apply(out);
      if (out.recurringEventId) out.own = true;
      if (series.has(eventId) && answerOf(out) !== was) {
        for (const e of data.events) if (e.recurringEventId === eventId && !e.stale) { delete e.attendees.find((a) => a.self).comment; apply(e); }
      }
    }
    if (what.lost) { socket.destroy(); return true; }                         // done, but nobody hears of it
    send(200, out);
    return true;
  };
  const G = await startGoogle({ route });
  const EMAIL = { 'work-acct': WORK, 'home-acct': HOME };
  // As at Google: a primary calendar's id is the account's address.
  const rename = (from, to) => { for (const c of G.data.calendars) if (c.id === from) { c.id = to; c.primary = true; } for (const e of G.data.events) if (e.calendarId === from) e.calendarId = to; };
  rename('work', WORK); rename('personal', HOME);
  G.data.calendars.push({ id: 'colleague@example.com', accountId: 'work-acct', name: 'Colleague', primary: false, color: '#888888', accessRole: 'writer' });

  const guests = (answer) => [
    { email: 'ann@example.com', displayName: 'Ann Lee', organizer: true, responseStatus: 'accepted' },
    { email: WORK, self: true, responseStatus: answer },
    { email: 'bob@example.com', responseStatus: 'tentative', comment: 'maybe late' },
  ];
  const at = (ms, min = 30) => ({ start: { dateTime: new Date(ms).toISOString() }, end: { dateTime: new Date(ms + min * 60_000).toISOString() } });
  return {
    ...G, set: G.set, writes, series,
    /** An invitation on the work account. */
    invite(id, title, ms, answer = 'needsAction', more = {}) {
      const e = { calendarId: WORK, id, summary: title, status: 'confirmed', eventType: 'default', ...at(ms), attendees: guests(answer), ...more };
      G.data.events.push(e);
      return e;
    },
    weekly(id, title, first, n, answer = () => 'needsAction', every = 7) {
      series.set(id, { calendarId: WORK, id, iCalUID: `${id}@google.com`, summary: title, status: 'confirmed', recurrence: ['RRULE:FREQ=WEEKLY'], ...at(first), attendees: guests(answer(0)) });
      return Array.from({ length: n }, (_, k) => {
        const ms = first + k * every * DAY;
        const e = { calendarId: WORK, id: `${id}_${k}`, recurringEventId: id, originalStartTime: { dateTime: new Date(ms).toISOString() }, summary: title, status: 'confirmed', eventType: 'default', ...at(ms), attendees: guests(answer(k)) };
        G.data.events.push(e);
        return e;
      });
    },
    mine: (id) => (G.data.events.find((e) => e.id === id) ?? series.get(id)).attendees.find((a) => a.email === WORK),
    close: G.close,
  };
}

/** calendar.ts + calendarWrite.ts; the setting is `globalThis.__write`. */
export const buildWriter = () => buildMain({
  also: "export * from './calendarWrite'; export * from '@shared/calendarWrite';",
  extra: { './settings': 'const o = globalThis.__offline; export const getUiSettings = () => ({ calendarWrite: o.write });' },
});
