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
  type CreateRequest, type EditRequest, type Following, type FollowingAnswer, type FollowingRequest, type InviteAnswer, type ReplyRequest, type WriteFailure, type WriteResult, type WriteStatus,
} from '@shared/calendarWrite';
import type { CalendarEvent } from '@shared/types';

type GEvent = calendar_v3.Schema$Event;

/** Waits before a write Google turned away for coming too fast is sent again. */
const BACKOFF_MS = [1_000, 2_000, 4_000];
// Many dates at once are always too fast for Google (53 took it 77 s, seen
// 2026-12-25): each may wait longer, all of them together no longer than this.
const PATIENT_MS = [...BACKOFF_MS, 8_000, 16_000];
const PATIENCE_MS = 180_000;
/** Between two writes, once one was turned away. */
const GAP_MS = 1_000;
interface Pace { waits: number[]; gap: number; until: number }
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

async function answerOne(accountId: string, ev: GEvent, answer: InviteAnswer, note: string, mail = true, pace: Pace = { waits: BACKOFF_MS, gap: 0, until: Infinity }): Promise<GEvent> {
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
      calendarId: 'primary', eventId: id, sendUpdates: own || !mail ? 'none' : 'all',
      // attendeesOmitted: this is one guest's own answer, not the guest list.
      requestBody: { attendeesOmitted: true, attendees: [{ email: self.email, responseStatus: answer, ...(words ? { comment: words } : {}) }] },
    }, { ...o, ...ONCE }))).data;
  let sent: GEvent;
  try {
    if (pace.gap) await pause(pace.gap);
    for (let n = 0; ; n++) {
      try { sent = await send(); break; } catch (e) {
        const wait = pace.waits[n] * (1 + Math.random() / 2);
        if (n >= pace.waits.length || !failure(e).tooFast || Date.now() + wait > pace.until) throw e;
        pace.gap = GAP_MS;
        await pause(wait);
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
    const ev = await getEvent(req.accountId, req.eventId);
    if (req.following && ev.recurringEventId) return (await readSeries(req.accountId, ev, req.following, req.answer)).dates.every((e) => answerOf(e) === req.answer);
    const self = selfOf(ev);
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

// ── this date and the ones after it ─────────────────────────────────────

const FOLLOWING_MS = 366 * 86_400_000;
/** More are not written one by one. */
const MAX_DATES = 60;
const PAGE = 2500;                                                          // Google's largest

type When = GEvent['start'];
const startMs = (d: When): number => Date.parse(d?.dateTime ?? `${d?.date}T00:00:00`);
const answerOf = (ev: GEvent): string => selfOf(ev)?.responseStatus ?? 'needsAction';
const rsvpOf = (ev: GEvent) => answerOf(ev) as CalendarEvent['rsvp'];
const noteThere = (ev: GEvent): string => selfOf(ev)?.comment ?? '';
const iso = (ms: number): string => new Date(ms).toISOString();

/** Dates of a series, with nothing of them but when they are and the user's own answer. */
async function datesOf(accountId: string, seriesId: string, range: { timeMin?: string; timeMax?: string }, size = PAGE, enough: (l: GEvent[]) => boolean = () => false): Promise<GEvent[]> {
  const out: GEvent[] = [];
  let pageToken: string | undefined;
  do {
    const pt = pageToken;
    const { data } = await onCalendar(accountId, 'events.instances', (c, o) => c.events.instances({
      calendarId: 'primary', eventId: seriesId, ...range, maxResults: size, maxAttendees: 1, pageToken: pt,
      fields: 'nextPageToken,items(id,status,start,end,originalStartTime,attendees(email,self,organizer,responseStatus,comment))',
    }, o));
    out.push(...(data.items ?? []).filter((e) => e.status !== 'cancelled'));
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken && !enough(out));
  return out;
}

interface Series {
  master: GEvent;
  /** The dates that go along, in order, the clicked one first. */
  dates: GEvent[];
  kept: GEvent[];
  /** An answer to the series itself changes these dates and nothing else. */
  whole: boolean;
  /** There are dates past the 12 months. */
  more: boolean;
  before: boolean;
}

/**
 * An answer to the series itself makes Google replace the answer and the note
 * of EVERY date, past ones and those answered by themselves too (seen
 * 2026-12-24). So that is sent only when no date has anything to lose; else
 * date by date, and nothing is ever overwritten to be put back.
 *
 * `answer`: it is being sent. Then only the dates in `f` go along. Without, it
 * is being planned, and a date `f` doesn't know is judged by what it has.
 */
async function readSeries(accountId: string, first: GEvent, f?: Pick<Following, 'dates' | 'keep'>, answer?: InviteAnswer): Promise<Series> {
  const seriesId = first.recurringEventId!;
  const master = await getEvent(accountId, seriesId).catch((e) => {
    throw failure(e).reason === 'gone' ? new Failed('refused', 'You’re invited to this date only, not to the series.') : e;
  });
  const from = startMs(first.start);
  const horizon = from + FOLLOWING_MS;
  const near = (await datesOf(accountId, seriesId, { timeMax: iso(horizon) })).filter((e) => startMs(e.start) < horizon);
  const after = near.filter((e) => startMs(e.start) >= from && selfOf(e)).sort((a, b) => startMs(a.start) - startMs(b.start));
  if (!after.some((e) => e.id === first.id)) throw new Failed('gone', 'This event isn’t on your calendar any more.');
  const others = after.filter((e) => e.id !== first.id);

  // Not answered by itself: unanswered, or as the series is. Or as the clicked
  // date and most others are: answered from some date on, which the series
  // itself doesn't show.
  const together = (e: GEvent): boolean => ['needsAction', answerOf(master)].includes(answerOf(e))
    || (answerOf(e) === answerOf(first) && others.filter((x) => answerOf(x) === answerOf(e)).length * 2 > others.length);
  const goes = (e: GEvent): boolean => {
    if (e.id === first.id) return !answer || !f?.keep.includes(e.id!);
    if (noteThere(e) !== '' && noteThere(e) !== noteThere(master)) return false;
    // Its answer may be gone since: the organizer moved the series.
    if (f?.keep.includes(e.id!) && (answer || answerOf(e) !== 'needsAction')) return false;
    const known = f?.dates[e.id!];
    if (known && (answerOf(e) === answer || known.includes(rsvpOf(e)))) return true;
    return !answer && together(e);
  };
  // The first one first, also beside another at the same time.
  const all = [first, ...others];
  const like = (e: GEvent): boolean => !!selfOf(e) && answerOf(e) === answerOf(master) && noteThere(e) === ''
    && (!e.originalStartTime || startMs(e.originalStartTime) === startMs(e.start));
  const even = noteThere(master) === '' && all.every(goes) && near.every((e) => startMs(e.start) >= from && like(e));
  const beyond = (e: GEvent): boolean => startMs(e.start) >= horizon;
  // Before the series itself is written every later date is looked at, whatever
  // the size of Google's pages (a series without an end stops at some 700).
  const later = (await datesOf(accountId, seriesId, { timeMin: iso(horizon) }, even ? PAGE : 50, (l) => !even && l.some(beyond))).filter(beyond);
  return {
    master, dates: all.filter(goes), kept: all.filter((e) => !goes(e)),
    whole: even && later.every(like), more: later.length > 0, before: near.some((e) => startMs(e.start) < from),
  };
}

const tooMany = (n: number): Failed => new Failed('refused', `That is ${n} dates in the next 12 months, too many for yCal to answer one by one.`);

function mayFollow(ev: GEvent): void {
  if (selfOf(ev)?.organizer || ev.organizer?.self) throw new Failed('refused', 'You’re the organizer of this event.');
  if (!selfOf(ev) || ev.status === 'cancelled') throw new Failed('gone', 'You’re not on this event’s guest list any more.');
  if (startMs(ev.end) <= Date.now()) throw new Failed('refused', 'This date is over.');
}

/** What would be answered and what kept: shown before anything is sent. It only reads, so it waits for no reply and holds none up. */
export async function planFollowing(req: FollowingRequest): Promise<FollowingAnswer> {
  try {
    await allowed(req.accountId);
    const ev = await getEvent(req.accountId, req.eventId);
    if (!ev.recurringEventId) throw new Failed('refused', 'This event doesn’t repeat any more.');
    mayFollow(ev);
    const s = await readSeries(req.accountId, ev, req.given);
    if (!s.whole && s.dates.length > MAX_DATES) throw tooMany(s.dates.length);
    const at = (e: GEvent) => ({ start: e.start?.dateTime ?? `${e.start?.date}T00:00:00`, allDay: !e.start?.dateTime });
    return {
      ok: true, dates: s.dates.map((e) => ({ id: e.id!, rsvp: rsvpOf(e) })), last: at(s.dates[s.dates.length - 1]),
      kept: s.kept.map((e) => ({ id: e.id!, ...at(e), rsvp: rsvpOf(e) })), whole: s.whole, more: s.more, before: s.before,
    };
  } catch (e) {
    const f = failure(e);
    return { ok: false, reason: f.reason, message: f.message };
  }
}

async function answerFollowing(accountId: string, first: GEvent, answer: InviteAnswer, f: Following): Promise<WriteResult> {
  mayFollow(first);
  // Nothing was sent yet.
  const s = await readSeries(accountId, first, f, answer).catch((e) => {
    const x = failure(e);
    throw x.reason === 'unknown' ? new Failed('offline', 'Google can’t be reached.') : x;
  });
  const has = (e: GEvent): boolean => answerOf(e) === answer;
  let done = s.dates.filter(has);
  const todo = s.dates.filter((e) => !has(e));
  let failed: Failed | null = null;
  // The organizer is mailed once, not for every date, nor again on a second
  // try: by then the series, or the date the mail was for, has the answer it hadn't.
  let told = !!f.told || (f.whole && has(s.master)) || done.some((e) => e.id === f.lead);

  // It said every date, also those past the 12 months: that or nothing.
  if (f.whole && !s.whole && s.more && !has(s.master)) throw new Failed('changed', 'One of its dates was answered or changed meanwhile. Look at the dates and answer again.');
  if (f.whole && s.whole && todo.length > 0) {
    await answerOne(accountId, s.master, answer, '', !told);
    told = true;
    // The series has it. Its dates are asked for: they are what is shown.
    const now = await datesOf(accountId, first.recurringEventId!, { timeMax: iso(startMs(first.start) + FOLLOWING_MS) }).catch(() => null);
    const ids = new Set(s.dates.map((e) => e.id));
    done = (now ?? []).filter((e) => ids.has(e.id) && has(e));
    if (done.length < s.dates.length) failed = new Failed('unknown', `Google took it for the whole series, but ${now ? 'doesn’t show it on every date yet' : 'didn’t say for which dates'}. Sending it again is safe.`);
  } else if (f.whole && has(s.master) && todo.length > MAX_DATES) {
    failed = new Failed('unknown', 'Google took it for the whole series, but doesn’t show it on every date yet. Try again in a minute.');
  } else if (todo.length > 0) {
    if (todo.length > MAX_DATES) throw tooMany(todo.length);
    const pace: Pace = { waits: PATIENT_MS, gap: 0, until: Date.now() + PATIENCE_MS };
    const one = async (e: GEvent): Promise<void> => {
      try {
        if (!calendarWriteEnabled()) throw new Failed('off', 'Replying was switched off in Settings.');
        done.push(await answerOne(accountId, e, answer, '', !told, pace));
        told = true;
      } catch (x) {
        const why = failure(x);
        // Taken off the calendar meanwhile: nothing to answer. Not so the one that was clicked.
        if (why.reason !== 'gone' || e.id === first.id) failed ??= why;
      }
    };
    while (!failed && todo.length > 0) await one(todo.shift()!);
  }

  const events = done.flatMap((e) => shapeEvent(accountId, 'primary', e) ?? []);
  recordReplies(events);
  if (!failed) return { ok: true, events };
  const why = failed as Failed;
  console.error('[yCal] calendar write stopped:', why.reason, why.message, `${done.length}/${s.dates.length}`);
  if (done.length === 0) return { ok: false, reason: why.reason, message: why.message, told };
  const have = new Set(done.map((e) => e.id));
  const not = s.dates.filter((e) => !have.has(e.id)).map((e) => new Date(startMs(e.start)).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
  const which = not.slice(0, 3).join(', ') + (not.length > 3 ? ` and ${not.length - 3} more` : '');
  return { ok: false, reason: 'partial', message: `${done.length} of ${s.dates.length} dates have your reply. Not yet: ${which}. ${why.message}`, events, told };
}

/**
 * One event, or one date of a series; with `following` the dates after it too.
 * Never handed the series itself.
 */
export function replyToInvite(req: ReplyRequest): Promise<WriteResult> {
  return inTurn(() => run(req.accountId, async () => {
    const note = noteOf(req);
    if (!['accepted', 'tentative', 'declined'].includes(req.answer)) throw new Failed('refused', 'Not a reply.');
    const ev = await getEvent(req.accountId, req.eventId).catch((e) => {
      const f = failure(e);
      throw f.reason === 'unknown' ? new Failed('offline', 'Google can’t be reached.') : f;     // nothing was sent yet
    });
    if (ev.recurrence) throw new Failed('refused', 'yCal answers the dates of a series, not the series.');
    if (req.following && ev.recurringEventId) return answerFollowing(req.accountId, ev, req.answer, req.following);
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
