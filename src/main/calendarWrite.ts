// The one place yCal changes a Google calendar: answering an invite, creating
// an event and changing one. Its ways of being wrong are worse than a read's: a reply
// shown as sent that never was, an invitation mailed twice, an answer given in
// a colleague's name. So: nothing is written with the setting off, every
// success is what Google's own answer says (not a 200), and a write that got
// no answer is looked up before it is called failed.
import { createHash } from 'node:crypto';
import type { calendar_v3 } from 'googleapis';
import { accountGrantedScopes } from './auth';
import { onCalendar, ownedCalendars, recordReplies, recordWhole, shapeEvent } from './calendar';
import { isDemoMode } from './demoData';
import { getUiSettings } from './settings';
import { getAccount, listAccounts } from './tokenStore';
import {
  CALENDAR_WRITE_SCOPE, isEmail,
  type CreateRequest, type EditRequest, type InviteAnswer, type ReplyRequest, type WriteFailure, type WriteResult, type WriteStatus,
} from '@shared/calendarWrite';
import type { CalendarEvent } from '@shared/types';

type GEvent = calendar_v3.Schema$Event;

/** Waits before a write Google turned away for coming too fast is sent again. */
const BACKOFF_MS = [1_000, 2_000, 4_000];

// The library tries a request again by itself; a write is ours to repeat.
const ONCE = { retry: false };

export const calendarWriteEnabled = (): boolean => getUiSettings().calendarWrite?.enabled === true;

class Failed extends Error {
  constructor(readonly reason: WriteFailure, message: string, readonly tooFast = false) { super(message); }
}

const OFFLINE = 'You’re offline.';
const NO_PERMISSION = 'yCal isn’t allowed to change this calendar on this Mac yet.';

function failure(e: unknown): Failed {
  if (e instanceof Failed) return e;
  const x = e as { code?: unknown; message?: string; response?: { status?: number; data?: { error?: unknown } } } | null;
  const status = x?.response?.status;
  const err = x?.response?.data?.error as string | { message?: string; status?: string; errors?: Array<{ reason?: string }> } | undefined;
  if (err === 'invalid_grant' || /invalid_grant/.test(x?.message ?? '') || status === 401) return new Failed('permission', 'Your Google sign-in has expired on this Mac.');
  const detail = typeof err === 'object' ? err : undefined;
  const reasons = (detail?.errors ?? []).map((r) => r.reason ?? '');
  if (status === 403 && (reasons.includes('insufficientPermissions') || /insufficient.*scope/i.test(detail?.message ?? ''))) return new Failed('permission', NO_PERMISSION);
  if (status === 404 || status === 410) return new Failed('gone', 'This event isn’t on your calendar any more.');
  if (status === 412) return new Failed('changed', 'Somebody answered or changed this event just now.');
  if (status === 429 || reasons.some((r) => /limit|quota/i.test(r))) {
    return new Failed('refused', 'Google is getting too many requests. Wait a minute.', status === 429 || reasons.some((r) => /^(user)?rateLimitExceeded$/i.test(r)));
  }
  if (status !== undefined && status >= 500) return new Failed('unknown', 'Google had a problem.');
  if (status !== undefined) return new Failed('refused', `Google refused it${detail?.message ? `: ${detail.message}` : ''}.`);
  // Could not even reach Google: nothing was sent.
  if (/^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL|EHOSTDOWN)$/.test(String(x?.code ?? ''))) return new Failed('offline', OFFLINE);
  return new Failed('unknown', 'Google didn’t answer.');
}

async function allowed(accountId: string): Promise<void> {
  if (!calendarWriteEnabled()) throw new Failed('off', 'Replying and creating events is switched off in Settings.');
  if (isDemoMode()) throw new Failed('refused', 'Demo data can’t be changed.');
  const acc = getAccount(accountId);
  if (!acc) throw new Failed('permission', 'This Google account isn’t signed in on this Mac.');
  // null: could not ask. Google itself decides then.
  const scopes = await accountGrantedScopes(acc);
  if (scopes && !scopes.includes(CALENDAR_WRITE_SCOPE)) throw new Failed('permission', NO_PERMISSION);
}

export async function calendarWriteStatus(): Promise<WriteStatus> {
  if (!calendarWriteEnabled()) return { enabled: false, accounts: {} };
  const accounts = await Promise.all(listAccounts().map(async (a) => {
    const scopes = await accountGrantedScopes(a);
    return [a.id, scopes && scopes.includes(CALENDAR_WRITE_SCOPE)] as const;
  }));
  return { enabled: true, accounts: Object.fromEntries(accounts) };
}

async function run(accountId: string, fn: () => Promise<WriteResult>): Promise<WriteResult> {
  try {
    await allowed(accountId);
    return await fn();
  } catch (e) {
    const f = failure(e);
    console.error('[yCal] calendar write failed:', f.reason, f.message);
    return { ok: false, reason: f.reason, message: f.message };
  }
}

// ── replying ────────────────────────────────────────────────────────────

const noteOf = (req: ReplyRequest): string => (req.note ?? '').trim().slice(0, 500);
const selfOf = (ev: GEvent) => (ev.attendees ?? []).find((a) => a.self);

/** The user's own copy: always the primary calendar, whatever the window shows. */
const getEvent = async (accountId: string, eventId: string): Promise<GEvent> =>
  (await onCalendar(accountId, 'events.get', (c, o) => c.events.get({ calendarId: 'primary', eventId }, o))).data;

async function answerOne(accountId: string, ev: GEvent, answer: InviteAnswer, note: string): Promise<GEvent> {
  const self = selfOf(ev);
  // The organizer's own answer has nobody to go to, and no note.
  const own = !!(self?.organizer || ev.organizer?.self);
  if (!ev.id || !self?.email || ev.status === 'cancelled') throw new Failed('gone', 'You’re not on this event’s guest list any more.');
  const id = ev.id;
  const words = own ? '' : note;
  const took = (x: GEvent): boolean => selfOf(x)?.responseStatus === answer && (!words || !!selfOf(x)?.comment);
  // With nothing to go by but what is there: an older note is not this one.
  const there = (x: GEvent): boolean => took(x) && (!words || selfOf(x)?.comment === words);
  // Already so (an earlier try got through after all): a second write is a second mail.
  if (there(ev)) return ev;
  const send = async (): Promise<GEvent> => (await onCalendar(accountId, 'events.patch', (c, o) => c.events.patch({
      calendarId: 'primary', eventId: id, sendUpdates: own ? 'none' : 'all',
      // attendeesOmitted: this is one guest's own answer, not the guest list.
      requestBody: { attendeesOmitted: true, attendees: [{ email: self.email, responseStatus: answer, ...(words ? { comment: words } : {}) }] },
    }, { ...o, ...ONCE }))).data;
  let sent: GEvent;
  try {
    for (let n = 0; ; n++) {
      try { sent = await send(); break; } catch (e) {
        if (n >= BACKOFF_MS.length || !failure(e).tooFast) throw e;
        await new Promise((r) => setTimeout(r, BACKOFF_MS[n] * (1 + Math.random() / 2)));
      }
    }
  } catch (e) {
    const f = failure(e);
    if (f.reason !== 'unknown') throw f;
    // It may have got through all the same.
    const now = await getEvent(accountId, id).catch(() => null);
    if (now && there(now)) return now;
    throw new Failed('unknown', now ? f.message : `${f.message} yCal can’t tell whether your reply went out; sending it again is safe.`);
  }
  if (took(sent)) return sent;
  const now = await getEvent(accountId, id);
  if (!took(now)) throw new Failed('refused', 'Google didn’t keep the reply.');
  return now;
}

/** Does Google have this reply, note and all? */
export async function hasReply(req: ReplyRequest): Promise<boolean> {
  try {
    const self = selfOf(await getEvent(req.accountId, req.eventId));
    const note = noteOf(req);
    return self?.responseStatus === req.answer && (!note || self.comment === note);
  } catch (e) {
    if (failure(e).reason === 'gone') return false;
    throw e;
  }
}

// One reply at a time, in the order they were asked for.
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const p = turn.then(fn);
  turn = p.catch(() => {});
  return p;
}

/**
 * One event, or one date of a series. Never the series itself: Google then
 * replaces the answer and the note of every date, also one the user had
 * answered by itself, so that is left to Google Calendar's own page.
 */
export function replyToInvite(req: ReplyRequest): Promise<WriteResult> {
  return inTurn(() => run(req.accountId, async () => {
    const note = noteOf(req);
    if (!['accepted', 'tentative', 'declined'].includes(req.answer)) throw new Failed('refused', 'Not a reply.');
    const ev = await getEvent(req.accountId, req.eventId).catch((e) => {
      const f = failure(e);
      throw f.reason === 'unknown' ? new Failed('offline', 'Google can’t be reached.') : f;     // nothing was sent yet
    });
    if (ev.recurrence) throw new Failed('refused', 'yCal answers one date of a series at a time.');
    const row = shapeEvent(req.accountId, 'primary', await answerOne(req.accountId, ev, req.answer, note));
    const events = row ? [row] : [];
    recordReplies(events);
    return { ok: true, events };
  }));
}

// ── creating ────────────────────────────────────────────────────────────

/** Google takes an id of ours: 5-1024 characters of 0-9 a-v, which hex is. */
export const eventIdFor = (requestId: string): string => createHash('sha256').update(requestId).digest('hex');

export function createCalendarEvent(req: CreateRequest): Promise<WriteResult> {
  return run(req.accountId, async () => {
    const title = req.title.trim();
    const start = Date.parse(req.start);
    const end = Date.parse(req.end);
    const me = getAccount(req.accountId)!.email;
    const guests = [...new Set(req.guests.map((g) => g.trim().toLowerCase()))].filter((g) => g !== me.toLowerCase());
    if (!title || !req.requestId || !(end > start)) throw new Failed('refused', 'The event needs a title and an end after its start.');
    const bad = guests.find((g) => !isEmail(g));
    if (bad) throw new Failed('refused', `“${bad}” isn’t an email address.`);
    const cals = await ownedCalendars(req.accountId).catch((e) => { throw failure(e); });
    if (!cals.some((c) => c.id === req.calendarId)) throw new Failed('refused', 'yCal only creates events on calendars you own.');

    const id = eventIdFor(req.requestId);
    const body: GEvent = {
      summary: title,
      start: { dateTime: new Date(start).toISOString(), timeZone: req.timeZone },
      end: { dateTime: new Date(end).toISOString(), timeZone: req.timeZone },
      // With guests the user is on the list too, going.
      ...(guests.length > 0 ? { attendees: [{ email: me, responseStatus: 'accepted' }, ...guests.map((email) => ({ email }))] } : {}),
    };
    const sendUpdates = guests.length > 0 ? 'all' : 'none';
    const at = { calendarId: req.calendarId, eventId: id };
    const find = async (): Promise<GEvent | null> => {
      try { return (await onCalendar(req.accountId, 'events.get', (c, o) => c.events.get(at, o))).data; } catch (e) {
        if (failure(e).reason === 'gone') return null;
        throw e;
      }
    };
    const same = (ev: GEvent): boolean => ev.summary === title
      && Date.parse(ev.start?.dateTime ?? '') === start && Date.parse(ev.end?.dateTime ?? '') === end
      && [...new Set((ev.attendees ?? []).map((a) => (a.email ?? '').toLowerCase()))].filter((x) => x !== me.toLowerCase()).sort().join() === [...guests].sort().join();

    let made: GEvent;
    try {
      made = (await onCalendar(req.accountId, 'events.insert', (c, o) =>
        c.events.insert({ calendarId: req.calendarId, sendUpdates, requestBody: { ...body, id } }, { ...o, ...ONCE }))).data;
    } catch (e) {
      const conflict = (e as { response?: { status?: number } } | null)?.response?.status === 409;
      const f = failure(e);
      if (!conflict && f.reason !== 'unknown') throw f;
      const there = await find().catch(() => undefined);
      if (there === undefined) throw new Failed('unknown', `${conflict ? 'Google didn’t answer.' : f.message} yCal can’t tell whether the event was created; trying again won’t make a second one.`);
      if (there === null) throw conflict ? new Failed('refused', 'Google refused it.') : f;
      if (there.status === 'cancelled') throw new Failed('refused', 'This event was created and deleted again. Start a new one.');
      // An earlier try got through; changed since → bring it up to date.
      const had = (there.attendees ?? []).length > 0;
      // As Google has them: a guest sent by address only loses the answer they gave.
      const asThere = (a: { email?: string | null }) => there.attendees?.find((t) => t.email?.toLowerCase() === a.email?.toLowerCase()) ?? a;
      try {
        // Guests taken off since have to be named as gone, and hear of it.
        made = same(there) ? there : (await onCalendar(req.accountId, 'events.patch', (c, o) =>
          c.events.patch({ ...at, sendUpdates: had ? 'all' : sendUpdates, requestBody: { ...body, attendees: (body.attendees ?? []).map(asThere) } }, { ...o, ...ONCE }))).data;
      } catch (x) {
        const f = failure(x);
        throw new Failed('created', `The event was already created by an earlier try${f.reason === 'unknown' ? '; yCal can’t tell whether your latest changes are in it' : ', but without your latest changes'}. ${f.message}`);
      }
    }
    if (!same(made)) {
      const there = await find().catch(() => null);
      if (!there || !same(there)) throw new Failed('unknown', 'The event is on your calendar, but not as you entered it. Check it in Google Calendar.');
      made = there;
    }
    const row = shapeEvent(req.accountId, req.calendarId, made);
    if (row) recordWhole(row);
    return { ok: true, events: row ? [row] : [] };
  });
}

// ── changing ────────────────────────────────────────────────────────────

const NO_TITLE = '(no title)';                                               // as calendar.ts shows it
const msOf = (d: GEvent['start']): number => Date.parse(d?.dateTime ?? '');

/**
 * One event the user organizes, or one date of a series; never the series.
 * What Google has is read first and only the difference is sent, tied to that
 * version (If-Match), so neither an answer nor a change made meanwhile is
 * written over. Sent again after an unclear try, there is no difference left:
 * nobody is mailed twice.
 */
export function editCalendarEvent(req: EditRequest): Promise<WriteResult> {
  return inTurn(() => run(req.accountId, async () => {
    const at = { calendarId: req.calendarId, eventId: req.eventId };
    const read = async (): Promise<GEvent> => (await onCalendar(req.accountId, 'events.get', (c, o) => c.events.get(at, o))).data;
    const cals = await ownedCalendars(req.accountId).catch((e) => { throw failure(e); });
    if (!cals.some((c) => c.id === req.calendarId)) throw new Failed('refused', 'yCal only changes events on calendars you own.');
    const ev = await read().catch((e) => {
      const f = failure(e);
      throw f.reason === 'unknown' ? new Failed('offline', 'Google can’t be reached.') : f;     // nothing was sent yet
    });
    if (ev.status === 'cancelled') throw new Failed('gone', 'This event isn’t on your calendar any more.');
    if (ev.recurrence) throw new Failed('refused', 'yCal changes one date of a series at a time.');
    if (!ev.organizer?.self) throw new Failed('refused', 'Only the organizer can change this event.');
    if ((ev.eventType ?? 'default') !== 'default' || !ev.start?.dateTime || !ev.end?.dateTime) throw new Failed('refused', 'This kind of event can only be changed in Google Calendar.');
    if (ev.attendeesOmitted) throw new Failed('refused', 'Google didn’t give yCal the whole guest list.');
    if (msOf(ev.end) <= Date.now()) throw new Failed('refused', 'This event is over.');

    const me = getAccount(req.accountId)!.email.toLowerCase();
    const had = ev.attendees ?? [];
    const mail = (a: { email?: string | null }): string => (a.email ?? '').toLowerCase();
    const lower = (l: readonly string[]): string[] => [...new Set(l.map((g) => g.trim().toLowerCase()))];
    const elsewhere = (what: string): Failed => new Failed('changed', `Its ${what} was changed in Google Calendar meanwhile.`);
    const body: GEvent = {};

    const title = req.title?.trim();
    if (title === '') throw new Failed('refused', 'The event needs a title.');
    if (title !== undefined && title !== ev.summary) {
      if ((ev.summary ?? NO_TITLE) !== req.was.title) throw elsewhere('title');
      body.summary = title;
    }

    if (req.time) {
      const [start, end] = [Date.parse(req.time.start), Date.parse(req.time.end)];
      if (!(end > start)) throw new Failed('refused', 'The event has to end after its start.');
      if (start !== msOf(ev.start) || end !== msOf(ev.end)) {
        if (msOf(ev.start) !== Date.parse(req.was.start) || msOf(ev.end) !== Date.parse(req.was.end)) throw elsewhere('time');
        if (had.some((a) => a.resource)) throw new Failed('refused', 'A room is booked for it, so its time can only be changed in Google Calendar.');
        const on = (ms: number, was: GEvent['start']) => ({ dateTime: new Date(ms).toISOString(), timeZone: was?.timeZone ?? req.timeZone });
        body.start = on(start, ev.start);
        body.end = on(end, ev.end);
      }
    }

    const bad = lower(req.add).find((g) => !isEmail(g));
    if (bad) throw new Failed('refused', `“${bad}” isn’t an email address.`);
    const gone = lower(req.remove);
    const keep = had.filter((a) => a.self || a.resource || !gone.includes(mail(a)));
    const add = lower(req.add).filter((g) => g !== me && !keep.some((a) => mail(a) === g)).map((email) => ({ email }));
    if (add.length > 0 || keep.length < had.length) {
      // Guests who stay go back exactly as Google has them: one sent by address only loses their answer.
      body.attendees = had.length === 0 ? [{ email: me, responseStatus: 'accepted' }, ...add]
        : add.length > 0 || keep.some((a) => !a.self) ? [...keep, ...add] : [];
    }

    const people = (l: GEvent['attendees']): string => [...new Set((l ?? []).map(mail))].sort().join();
    const holds = (x: GEvent): boolean => (body.summary === undefined || x.summary === body.summary)
      && (!body.start || (msOf(x.start) === msOf(body.start) && msOf(x.end) === msOf(body.end)))
      && (!body.attendees || people(x.attendees) === people(body.attendees));

    let now = ev;
    if (Object.keys(body).length > 0) {
      const guests = [...had, ...add].some((a) => !('self' in a && a.self) && !('resource' in a && a.resource) && mail(a) !== me);
      try {
        now = (await onCalendar(req.accountId, 'events.patch', (c, o) => c.events.patch(
          { ...at, sendUpdates: guests ? 'all' : 'none', requestBody: body },
          { ...o, ...ONCE, ...(ev.etag ? { headers: { 'If-Match': ev.etag } } : {}) }))).data;
      } catch (e) {
        const f = failure(e);
        if (f.reason !== 'unknown') throw f;
        // It may have got through all the same.
        const there = await read().catch(() => null);
        if (!there || !holds(there)) throw new Failed('unknown', `${f.message} yCal can’t tell whether your changes were saved. Saving again is safe: nothing is sent twice.`);
        now = there;
      }
      if (!holds(now)) {
        now = await read().catch(() => now);
        if (!holds(now)) throw new Failed('unknown', 'Google saved it, but not as you entered it. Check it in Google Calendar.');
      }
    }
    const row = shapeEvent(req.accountId, req.calendarId, now);
    if (row) recordWhole(row);
    return { ok: true, events: row ? [row] : [] };
  }));
}
