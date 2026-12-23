// The one place yCal changes a Google calendar: answering an invite and
// creating an event. Its ways of being wrong are worse than a read's: a reply
// shown as sent that never was, an invitation mailed twice, an answer given in
// a colleague's name. So: nothing is written with the setting off, every
// success is what Google's own answer says (not a 200), and a write that got
// no answer is looked up before it is called failed.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app } from 'electron';
import type { calendar_v3 } from 'googleapis';
import { accountGrantedScopes } from './auth';
import { onCalendar, ownedCalendars, recordCreated, recordReplies, shapeEvent } from './calendar';
import { isDemoMode } from './demoData';
import { getUiSettings } from './settings';
import { getAccount, listAccounts } from './tokenStore';
import {
  CALENDAR_WRITE_SCOPE, isEmail,
  type CreateRequest, type InviteAnswer, type ReplyRequest, type ReplyScope, type Resume, type WriteFailure, type WriteResult, type WriteStatus,
} from '@shared/calendarWrite';
import type { CalendarEvent } from '@shared/types';

type GEvent = calendar_v3.Schema$Event;

// "This and following" has no API of its own. A series with nothing answered
// before that date is answered as a whole; otherwise date by date, this far
// ahead, and only when that is not too many writes.
const FOLLOWING_DAYS = 366;
const MAX_DATES = 60;
const AT_ONCE = 4;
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
  void settleOwed();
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

const selfOf = (ev: GEvent) => (ev.attendees ?? []).find((a) => a.self);
const startOf = (ev: GEvent): string => ev.start?.dateTime ?? `${ev.start?.date}T00:00:00Z`;

/** The user's own copy: always the primary calendar, whatever the window shows. */
const getEvent = async (accountId: string, eventId: string): Promise<GEvent> =>
  (await onCalendar(accountId, 'events.get', (c, o) => c.events.get({ calendarId: 'primary', eventId }, o))).data;

async function answerOne(accountId: string, ev: GEvent, answer: InviteAnswer, /** undefined: as it is */ note: string | undefined, notify: 'all' | 'none'): Promise<GEvent> {
  const self = selfOf(ev);
  if (!ev.id || !self?.email || ev.status === 'cancelled') throw new Failed('gone', 'You’re not on this event’s guest list any more.');
  const id = ev.id;
  const took = (x: GEvent): boolean => selfOf(x)?.responseStatus === answer;
  const send = async (): Promise<GEvent> => (await onCalendar(accountId, 'events.patch', (c, o) => c.events.patch({
      calendarId: 'primary', eventId: id, sendUpdates: notify,
      // attendeesOmitted: this is one guest's own answer, not the guest list.
      requestBody: { attendeesOmitted: true, attendees: [{ email: self.email, responseStatus: answer, ...(note !== undefined ? { comment: note } : {}) }] },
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
    if (now && took(now)) return now;
    throw new Failed('unknown', now ? f.message : `${f.message} yCal can’t tell whether your reply went out; sending it again is safe.`);
  }
  if (took(sent)) return sent;
  const now = await getEvent(accountId, id);
  if (!took(now)) throw new Failed('refused', 'Google didn’t keep the reply.');
  return now;
}

async function instances(accountId: string, seriesId: string, range: { timeMin?: string; timeMax?: string }, max?: number): Promise<GEvent[]> {
  const out: GEvent[] = [];
  let pageToken: string | undefined;
  do {
    const pt = pageToken;
    const res = await onCalendar(accountId, 'events.instances', (c, o) =>
      c.events.instances({ calendarId: 'primary', eventId: seriesId, ...range, maxResults: max ?? 250, pageToken: pt }, o));
    out.push(...(res.data.items ?? []));
    pageToken = max ? undefined : res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Has the user answered none of the series' dates before `from`? */
async function untouchedBefore(accountId: string, seriesId: string, from: number): Promise<boolean> {
  return (await instances(accountId, seriesId, { timeMax: iso(from) }))
    .filter((e) => Date.parse(startOf(e)) < from && e.status !== 'cancelled')
    .every((e) => (selfOf(e)?.responseStatus ?? 'needsAction') === 'needsAction');
}

/** The series' dates from `from` on that the user is invited to, in order. */
async function datesFrom(accountId: string, seriesId: string, from: number): Promise<GEvent[]> {
  return (await instances(accountId, seriesId, { timeMin: iso(from), timeMax: iso(from + FOLLOWING_DAYS * 86_400_000) }))
    .filter((e) => Date.parse(startOf(e)) >= from && e.status !== 'cancelled' && selfOf(e))
    .sort((a, b) => Date.parse(startOf(a)) - Date.parse(startOf(b)));
}

const answerOf = (e: GEvent): Resume['was'] => (selfOf(e)?.responseStatus ?? null) as Resume['was'];

/**
 * Date by date, only what the user is changing is changed: dates still
 * unanswered, and those with the answer the first one had (`was`). Any other
 * answer was given to that date by itself and is kept.
 */
function sortDates(dates: GEvent[], answer: InviteAnswer, was: Resume['was']): { done: GEvent[]; todo: GEvent[]; kept: number } {
  const done = dates.filter((e) => answerOf(e) === answer);
  const todo = dates.filter((e) => answerOf(e) !== answer && (answerOf(e) === 'needsAction' || answerOf(e) === was));
  return { done, todo, kept: dates.length - done.length - todo.length };
}

/** May "this and following" be offered? When it can't be told, yes: sending says what is wrong. */
export async function canAnswerFollowing(req: Pick<ReplyRequest, 'accountId' | 'eventId' | 'answer'>): Promise<boolean> {
  try {
    await allowed(req.accountId);
    const ev = await getEvent(req.accountId, req.eventId);
    if (!ev.recurringEventId) return true;
    const from = Date.parse(startOf(ev));
    return await untouchedBefore(req.accountId, ev.recurringEventId, from)
      || sortDates(await datesFrom(req.accountId, ev.recurringEventId, from), req.answer, answerOf(ev)).todo.length <= MAX_DATES;
  } catch { return true; }
}

// Google answers every date of a series with it, also one the user had answered
// by itself: "No, on leave that week" turns into a yes nobody meant. Those are
// written back right after. What is not back yet is on disk before the series
// is answered, for Google doesn't show it any more: yCal may be quit, or the
// network gone, in between. Per device: only this Mac knows it is half done.
interface Owed { accountId: string; seriesId: string; /** what the series was answered */ answer: InviteAnswer; dates: OwnAnswer[] }
interface OwnAnswer { id: string; start: string; allDay: boolean; answer: InviteAnswer; note: string }
const OWED_FILE = 'calendar-put-back.json';
const OWED_AGAIN_MS = 5 * 60_000;
let owedList: Owed[] | null = null;
let owedTimer: ReturnType<typeof setTimeout> | undefined;
const owedPath = (): string => path.join(app.getPath('userData'), OWED_FILE);

function owed(): Owed[] {
  if (!owedList) {
    try { owedList = JSON.parse(fs.readFileSync(owedPath(), 'utf-8')) as Owed[]; } catch { /* none */ }
    if (!Array.isArray(owedList)) owedList = [];
  }
  return owedList;
}

function saveOwed(next: Owed[]): void {
  owedList = next.filter((o) => o.dates.length > 0);
  try {
    if (owedList.length === 0) { fs.rmSync(owedPath(), { force: true }); return; }
    fs.writeFileSync(`${owedPath()}.tmp`, JSON.stringify(owedList), { mode: 0o600 });
    fs.renameSync(`${owedPath()}.tmp`, owedPath());
  } catch (e) { console.error('[yCal] could not save the answers to put back:', e); }
}

const owedFor = (accountId: string, seriesId: string | null | undefined): Owed | undefined => owed().find((o) => o.accountId === accountId && o.seriesId === seriesId);
/** `dates` are all that is owed of this series now. */
const setOwed = (o: Owed, dates: OwnAnswer[]): void => saveOwed([...owed().filter((x) => x.accountId !== o.accountId || x.seriesId !== o.seriesId), { ...o, dates }]);

// One at a time: putting back must not cross with an answer being given.
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const p = turn.then(fn);
  turn = p.catch(() => {});
  return p;
}

/** What an earlier run, or a lost connection, left to put back. */
export async function settleOwed(): Promise<void> {
  clearTimeout(owedTimer);
  if (!calendarWriteEnabled() || isDemoMode() || owed().length === 0) return;
  await inTurn(async () => {
    for (const o of [...owed()]) {
      if (!getAccount(o.accountId)) { setOwed(o, []); continue; }
      await allowed(o.accountId).then(() => putBack(o.accountId, o.seriesId, true)).catch(() => {});
    }
  });
  settleLater();
}

function settleLater(): void {
  clearTimeout(owedTimer);
  if (owed().length === 0) return;
  owedTimer = setTimeout(() => void settleOwed(), OWED_AGAIN_MS);
  owedTimer.unref?.();
}

/** The dates whose own answer (or note) a new answer to the series would replace; the same answer as `first` has is being changed. */
async function ownAnswers(accountId: string, series: GEvent, first: GEvent, answer: InviteAnswer): Promise<GEvent[]> {
  const out: GEvent[] = [];
  let pageToken: string | undefined;
  do {
    const pt = pageToken;
    // Not expanded: the series, and only those of its dates that were changed.
    const { data } = await onCalendar(accountId, 'events.list', (c, o) =>
      c.events.list({ calendarId: 'primary', iCalUID: series.iCalUID!, singleEvents: false, maxResults: 250, pageToken: pt }, o));
    out.push(...(data.items ?? []));
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);
  return out.filter((e) => e.recurringEventId === series.id && e.status !== 'cancelled' && selfOf(e)
    && answerOf(e) !== 'needsAction' && answerOf(e) !== answerOf(first) && (answerOf(e) !== answer || selfOf(e)!.comment));
}

/** Writes back what is owed; `later`: only where the series' answer still stands. Null when all is back, else which dates are not. */
async function putBack(accountId: string, seriesId: string, later: boolean): Promise<{ dates: string; why: string } | null> {
  const o = owedFor(accountId, seriesId);
  if (!o) return null;
  let failed: Failed | null = null;
  let left = o.dates;
  const todo = [...o.dates];
  const back: GEvent[] = [];
  const worker = async (): Promise<void> => {
    for (let d = todo.shift(); d; d = todo.shift()) {
      const { id, answer, note } = d;
      try {
        const now = await getEvent(accountId, id);
        if (!later || answerOf(now) === o.answer) back.push(await answerOne(accountId, now, answer, note, 'none'));
      } catch (x) {
        const f = failure(x);
        if (f.reason !== 'gone') {
          failed ??= f;
          if (f.reason !== 'refused') todo.length = 0;     // the next one would fail as well
          continue;
        }
      }
      left = left.filter((x) => x.id !== id);
      setOwed(o, left);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  recordReplies(shaped(accountId, back));
  if (!failed) return null;
  settleLater();
  const day = (d: OwnAnswer): string => new Date(d.start).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.allDay ? { timeZone: 'UTC' } : {}) });
  const names = left.slice(0, 3).map(day).join(', ') + (left.length > 3 ? ` and ${left.length - 3} more` : '');
  return { dates: names, why: (failed as Failed).message };
}

const replaced = (x: { dates: string; why: string }, events: CalendarEvent[]): WriteResult => ({
  ok: false, reason: 'partial', message: `Your reply went out, but it also replaced your own answer for ${x.dates}. ${x.why}`, events, resume: { told: true, was: null, whole: true },
});

async function answerSeries(
  accountId: string, first: GEvent, answer: InviteAnswer, note: string | undefined, scope: ReplyScope, resume: Resume | undefined,
): Promise<WriteResult> {
  const seriesId = first.recurringEventId!;
  const from = Date.parse(startOf(first));
  // Left over from the last time: first, or it would count as what the user wants.
  const before = await putBack(accountId, seriesId, true);
  if (before) {
    if (resume?.told) return replaced(before, []);
    // Not this answer's doing, and nothing of it is sent.
    throw new Failed('refused', `Your own answer for ${before.dates} has to be put back first. ${before.why}`);
  }
  if (resume ? resume.whole : scope === 'all' || await untouchedBefore(accountId, seriesId, from)) {
    // Nothing is sent before it is known what has to be put back.
    const asking = (e: unknown): never => { const f = failure(e); throw f.reason === 'unknown' ? new Failed('offline', 'Google can’t be reached.') : f; };
    const series = await getEvent(accountId, seriesId).catch(asking);
    const own = await ownAnswers(accountId, series, first, answer).catch(asking);
    if (own.length > MAX_DATES) throw new Failed('refused', 'Too many dates of this series have an answer of their own. Answer them one by one.');
    const o: Owed = { accountId, seriesId, answer, dates: [] };
    if (own.length > 0) {
      setOwed(o, own.map((e) => ({ id: e.id!, start: startOf(e), allDay: !!e.start?.date, answer: answerOf(e) as InviteAnswer, note: selfOf(e)!.comment ?? '' }))
        .sort((a, b) => Date.parse(a.start) - Date.parse(b.start)));
    }
    try {
      await answerOne(accountId, series, answer, resume?.told ? undefined : note, resume?.told ? 'none' : 'all');
    } catch (e) {
      const f = failure(e);
      if (f.reason !== 'unknown') { if (own.length > 0) setOwed(o, []); throw f; }
      settleLater();
      return { ok: false, reason: 'unknown', message: f.message, resume: { told: false, was: null, whole: true } };
    }
    const after = await putBack(accountId, seriesId, false);
    // A date still showing its old answer has not caught up: not on screen yet, nor called kept.
    const now = await datesFrom(accountId, seriesId, from).catch(() => []);
    const mine = new Set(own.map((e) => e.id));
    const events = shaped(accountId, now.filter((e) => answerOf(e) === answer || mine.has(e.id)));
    recordReplies(events);
    if (after) return replaced(after, events);
    const kept = own.filter((e) => answerOf(e) !== answer && Date.parse(startOf(e)) >= from).length;
    return { ok: true, events, ...(kept > 0 ? { kept } : {}) };
  }
  const dates = await datesFrom(accountId, seriesId, from);
  const was = resume ? resume.was : answerOf(first);
  const { done: rows, todo, kept } = sortDates(dates, answer, was);
  if (todo.length > MAX_DATES) throw new Failed('refused', 'This series has too many dates to answer from here on. Open it to answer this event or all events.');
  // The organizer hears of it once, not of fifty dates, nor again on a retry.
  let told = resume?.told === true;
  let failed: Failed | null = null;
  const one = async (e: GEvent): Promise<void> => {
    const quiet = told;
    try {
      rows.push(await answerOne(accountId, e, answer, quiet ? undefined : note, quiet ? 'none' : 'all'));
      told = true;
    } catch (x) { failed ??= failure(x); }
  };
  // The first by itself: it is the one the organizer hears of.
  if (todo.length > 0) await one(todo.shift()!);
  const worker = async (): Promise<void> => { while (!failed && todo.length > 0) await one(todo.shift()!); };
  if (!failed) await Promise.all(Array.from({ length: AT_ONCE }, worker));
  const events = shaped(accountId, rows);
  recordReplies(events);
  if (failed) {
    const f = failed as Failed;
    if (rows.length === 0) throw f;
    return { ok: false, reason: 'partial', message: `${rows.length} of ${dates.length - kept} dates answered, then it stopped. ${f.message}`, events, resume: { told, was } };
  }
  const horizon = iso(from + FOLLOWING_DAYS * 86_400_000);
  const more = (await instances(accountId, seriesId, { timeMin: horizon }, 1).catch(() => [])).length > 0;
  return { ok: true, events, ...(more ? { until: horizon } : {}), ...(kept > 0 ? { kept } : {}) };
}

function shaped(accountId: string, evs: GEvent[]): CalendarEvent[] {
  return evs.flatMap((ev) => shapeEvent(accountId, 'primary', ev) ?? []);
}

export function replyToInvite(req: ReplyRequest): Promise<WriteResult> {
  const go = (): Promise<WriteResult> => run(req.accountId, async () => {
    const note = (req.note ?? '').trim().slice(0, 500) || undefined;
    if (!['accepted', 'tentative', 'declined'].includes(req.answer)) throw new Failed('refused', 'Not a reply.');
    const ev = await getEvent(req.accountId, req.eventId).catch((e) => {
      const f = failure(e);
      throw f.reason === 'unknown' ? new Failed('offline', 'Google can’t be reached.') : f;     // nothing was sent yet
    });
    if (selfOf(ev)?.organizer || ev.organizer?.self) throw new Failed('refused', 'You’re the organizer of this event.');
    if (req.scope !== 'this' && ev.recurringEventId) return answerSeries(req.accountId, ev, req.answer, note, req.scope, req.resume);
    const events = shaped(req.accountId, [await answerOne(req.accountId, ev, req.answer, note, 'all')]);
    const o = owedFor(req.accountId, ev.recurringEventId);
    if (o) setOwed(o, o.dates.filter((d) => d.id !== ev.id));     // the later answer counts
    recordReplies(events);
    return { ok: true, events };
  });
  return req.scope !== 'this' || owed().length > 0 ? inTurn(go) : go();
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
      made = same(there) ? there : (await onCalendar(req.accountId, 'events.patch', (c, o) => c.events.patch({ ...at, sendUpdates, requestBody: body }, { ...o, ...ONCE }))).data;
    }
    if (!same(made)) {
      const there = await find().catch(() => null);
      if (!there || !same(there)) throw new Failed('unknown', 'The event is on your calendar, but not as you entered it. Check it in Google Calendar.');
      made = there;
    }
    const row = shapeEvent(req.accountId, req.calendarId, made);
    if (row) recordCreated(row);
    return { ok: true, events: row ? [row] : [] };
  });
}
