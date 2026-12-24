// Replying to invites and creating events: what main and the window agree on.
// Pure. The only writer is src/main/calendarWrite.ts; off by default
// (`calendarWrite.enabled`).
import type { CalendarEvent, CalendarSummary, EventAttendee } from './types';

// Only calendars the user owns: enough to answer an invite (the user's own
// copy) and to create events, and nothing on anybody else's calendar.
export const CALENDAR_WRITE_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned';

export type InviteAnswer = 'accepted' | 'tentative' | 'declined';
export const ANSWER_WORD: Record<InviteAnswer, string> = { accepted: 'Yes', tentative: 'Maybe', declined: 'No' };

export interface ReplyRequest {
  accountId: string;
  eventId: string;
  answer: InviteAnswer;
  /** For the organizer; '' = none. */
  note?: string;
  /** This date of a series and the ones after it; absent = this date only. Never with a note. */
  following?: Following;
}

type Rsvp = CalendarEvent['rsvp'];
/** What the user was shown when they answered. Kept when it is tried again. */
export interface Following {
  /** The dates that go along, and the answers they had. One that has another by now was answered meanwhile. */
  ids: string[];
  was: Rsvp[];
  /** Dates that keep their answer: never written, whatever they look like by now. */
  keep: string[];
  /** The answer of the date that was clicked. */
  first: Rsvp;
}

/** What "this and following" would do, as said before it is sent. */
export interface FollowingPlan {
  ok: true;
  /** In order, the clicked one first. */
  ids: string[];
  was: Rsvp[];
  last: { start: string; allDay: boolean };
  /** Answered by themselves: left as they are. */
  kept: Array<{ id: string; start: string; allDay: boolean; rsvp: Rsvp }>;
  /** `ids` are the next 12 months'. more: 'set' = later dates get the answer too; 'left' = they don't. */
  more: 'none' | 'set' | 'left';
  /** There are dates before it: never changed. */
  before: boolean;
}
/** `given`: an answer that is on its way or stopped half-way; its dates still go together. */
export interface FollowingRequest { accountId: string; eventId: string; given?: Following }
export type FollowingAnswer = FollowingPlan | { ok: false; reason: WriteFailure; message: string };

/** `event`: as Google had it when it was answered, to say which one if it fails. */
export interface AskedReply extends ReplyRequest { event: CalendarEvent }

export interface CreateRequest {
  /** One per form, kept when it is tried again: the event's id comes from it,
   * so a second try can never make a second event. */
  requestId: string;
  accountId: string;
  calendarId: string;
  title: string;
  /** ISO, with offset or Z. */
  start: string;
  end: string;
  timeZone: string;
  guests: string[];
}

/** One event, or one date of a series, that the user organizes. Only what was changed is in it. */
export interface EditRequest {
  accountId: string;
  calendarId: string;
  eventId: string;
  /** As the form showed it: what somebody changed since is not written over. */
  was: { title: string; start: string; end: string };
  title?: string;
  time?: { start: string; end: string };
  add: string[];
  remove: string[];
  timeZone: string;
}

// off         the setting is off
// permission  this Mac's sign-in may not write (or has expired)
// offline     never left this Mac
// refused     Google said no
// gone        the event is not there any more
// unknown     no answer: it may or may not have gone through
// created     an earlier try had made the event; what was changed since is not in it
// changed     somebody else changed it meanwhile; nothing was written
// partial     some dates of a series have the answer (`events`), the rest don't
export type WriteFailure = 'off' | 'permission' | 'offline' | 'refused' | 'gone' | 'unknown' | 'created' | 'changed' | 'partial';

export type WriteResult =
  | { ok: true; events: CalendarEvent[] }
  | { ok: false; reason: WriteFailure; message: string; events?: CalendarEvent[] };

/** A reply that failed with no window open to say so. */
export interface MissedReply { req: AskedReply; result: Extract<WriteResult, { ok: false }> }

/** Per account: may this Mac's sign-in write? null = could not be asked. */
export interface WriteStatus { enabled: boolean; accounts: Record<string, boolean | null> }

export interface GuestSuggestion {
  email: string;
  name: string;
  /** Past meetings together. */
  meetings: number;
  score: number;
}

const isOwnCopy = (e: CalendarEvent, calendars: readonly CalendarSummary[]): boolean =>
  calendars.some((c) => c.id === e.calendarId && c.accountId === e.accountId && c.primary);

/**
 * Can the user answer this event from yCal? `rsvp` alone is not enough: on a
 * colleague's shared calendar it is the COLLEAGUE's answer. Only the copy on
 * an account's own primary calendar is the user's.
 */
export function canAnswer(e: CalendarEvent, calendars: readonly CalendarSummary[]): boolean {
  if (e.rsvp === null || e.status === 'cancelled') return false;
  return isOwnCopy(e, calendars);
}

/** The user's own meeting. On a colleague's calendar `self` is the colleague. */
export function organizes(e: CalendarEvent, calendars: readonly CalendarSummary[]): boolean {
  return !!e.attendees?.some((a) => a.self && a.organizer) && isOwnCopy(e, calendars);
}

/** May this date's answer be given to the ones after it too? */
export const canAnswerFollowing = (e: CalendarEvent, calendars: readonly CalendarSummary[], now: number): boolean =>
  !!e.recurringEventId && canAnswer(e, calendars) && !organizes(e, calendars) && Date.parse(e.end) > now;

/** Why the user can't change this event from yCal; null = they can. Main looks again at what Google has. */
export function whyNotEdit(e: CalendarEvent, calendars: readonly CalendarSummary[], now: number): string | null {
  const cal = calendars.find((c) => c.id === e.calendarId && c.accountId === e.accountId);
  if (cal?.accessRole !== 'owner') return 'yCal only changes events on calendars you own.';
  if (e.attendees?.length && !e.attendees.some((a) => a.self && a.organizer)) return 'Only the organizer can change this event.';
  if (e.status === 'cancelled') return 'This event was cancelled.';
  if ((e.eventType ?? 'default') !== 'default') return 'This kind of event can only be changed in Google Calendar.';
  if (e.allDay) return 'All-day events can only be changed in Google Calendar.';
  if (e.guestsMissing) return 'Google didn’t give yCal the whole guest list. Change it in Google Calendar.';
  if (Date.parse(e.end) <= now) return 'This event is over.';
  return null;
}

/** A room answers for itself, and moving its event may lose it. */
export const hasRoom = (e: CalendarEvent): boolean => !!e.attendees?.some((a) => a.resource);
/** The guests a form lists: neither the user nor the rooms. */
export const guestsOf = (e: CalendarEvent): EventAttendee[] => (e.attendees ?? []).filter((a) => !a.self && !a.resource && a.email);

/** What a filled-in form changes. */
export function editChanges(e: CalendarEvent, f: { title: string; start: string; end: string; guests: readonly string[] }): Pick<EditRequest, 'title' | 'time' | 'add' | 'remove'> & { any: boolean; asksAgain: boolean } {
  const had = guestsOf(e).map((a) => a.email.toLowerCase());
  const want = f.guests.map((g) => g.toLowerCase());
  const add = want.filter((g) => !had.includes(g));
  const remove = had.filter((g) => !want.includes(g));
  const title = f.title.trim() !== e.title.trim() ? f.title.trim() : undefined;
  const moved = Date.parse(f.start) !== Date.parse(e.start);
  const time = moved || Date.parse(f.end) !== Date.parse(e.end) ? { start: f.start, end: f.end } : undefined;
  return {
    ...(title !== undefined ? { title } : {}), ...(time ? { time } : {}), add, remove,
    any: title !== undefined || !!time || add.length + remove.length > 0,
    // Google clears the guests' answers when the start moves, not for a new end (seen 2026-12-24).
    asksAgain: moved && had.some((g) => want.includes(g)),
  };
}

/** Invites still to be answered, soonest first; a series once, at its next unanswered date. */
export function unansweredInvites(events: readonly CalendarEvent[], calendars: readonly CalendarSummary[], now: number): CalendarEvent[] {
  const seen = new Set<string>();
  return events
    .filter((e) => e.rsvp === 'needsAction' && Date.parse(e.end) > now && canAnswer(e, calendars) && !organizes(e, calendars))
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    .filter((e) => {
      const k = `${e.accountId}|${e.recurringEventId ?? e.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/** The same event with the user's own answer changed. */
export function withAnswer(e: CalendarEvent, answer: CalendarEvent['rsvp']): CalendarEvent {
  if (!answer) return e;
  return { ...e, rsvp: answer, ...(e.attendees ? { attendees: e.attendees.map((a) => (a.self ? { ...a, rsvp: answer } : a)) } : {}) };
}

/** A Google Calendar link opened as the account it belongs to, not the browser's first one. */
export function asAccount(link: string, email: string): string {
  try { const u = new URL(link); u.searchParams.set('authuser', email); return u.href; } catch { return link; }
}

export const isEmail = (s: string): boolean => /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>".]+$/.test(s);

const nameFromEmail = (email: string): string => email.split('@')[0].split(/[._]/).filter(Boolean)
  .map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

const DAY = 86_400_000;
const HALF_LIFE_DAYS = 45;

/**
 * Everybody on the user's own events, who they meet most and latest first. A
 * small meeting says more than an all-hands; rooms and calendars are not guests.
 */
export function guestSuggestions(
  events: readonly CalendarEvent[], own: readonly string[], names: ReadonlyMap<string, string>, now: number,
): GuestSuggestion[] {
  const mine = new Set(own.map((x) => x.toLowerCase()));
  const out = new Map<string, { name: string | null; meetings: number; score: number }>();
  for (const e of events) {
    if (e.rsvp === 'declined' || e.status === 'cancelled') continue;
    const people = new Map((e.attendees ?? [])
      .filter((a) => !a.self && !a.resource && isEmail(a.email) && !/calendar\.google\.com$/i.test(a.email) && !mine.has(a.email.toLowerCase()))
      .map((a) => [a.email.toLowerCase(), a]));
    const days = Math.abs(now - Date.parse(e.start)) / DAY;
    for (const [email, a] of people) {
      const p = out.get(email) ?? { name: null, meetings: 0, score: 0 };
      p.name ??= a.name;
      if (Date.parse(e.start) <= now) p.meetings += 1;
      p.score += 0.5 ** (days / HALF_LIFE_DAYS) / Math.sqrt(people.size);
      out.set(email, p);
    }
  }
  return [...out].map(([email, p]) => ({ email, name: names.get(email) ?? p.name ?? nameFromEmail(email), meetings: p.meetings, score: p.score }))
    .sort((a, b) => b.score - a.score || a.email.localeCompare(b.email));
}

/** What the guest field offers for `query`: starts of names first, then anywhere. */
export function matchGuests(all: readonly GuestSuggestion[], query: string, taken: ReadonlySet<string>, max = 6): GuestSuggestion[] {
  const q = query.trim().toLowerCase();
  const rank = (p: GuestSuggestion): number => {
    if (!q) return 1;
    const name = p.name.toLowerCase();
    if (name.startsWith(q) || p.email.startsWith(q)) return 2;
    if ([...name.split(/\s+/), ...p.email.split('@')[0].split(/[._-]/)].some((w) => w.startsWith(q))) return 2;
    return name.includes(q) || p.email.includes(q) ? 1 : 0;
  };
  return all.filter((p) => !taken.has(p.email)).map((p) => ({ p, r: rank(p) })).filter((x) => x.r > 0)
    .sort((a, b) => b.r - a.r || b.p.score - a.p.score).slice(0, max).map((x) => x.p);
}
