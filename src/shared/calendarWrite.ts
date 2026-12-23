// Replying to invites and creating events: what main and the window agree on.
// Pure. The only writer is src/main/calendarWrite.ts; off by default
// (`calendarWrite.enabled`).
import type { CalendarEvent, CalendarSummary } from './types';

// Only calendars the user owns: enough to answer an invite (the user's own
// copy) and to create events, and nothing on anybody else's calendar.
export const CALENDAR_WRITE_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned';

export type InviteAnswer = 'accepted' | 'tentative' | 'declined';
export const ANSWER_WORD: Record<InviteAnswer, string> = { accepted: 'Yes', tentative: 'Maybe', declined: 'No' };

/** This event only; this and every later one of its series; or the whole series. */
export type ReplyScope = 'this' | 'following' | 'all';

/** A series whose answering was cut short: what trying again has to know. */
export interface Resume {
  /** The organizer has heard already. */
  told: boolean;
  /** The answer being changed: what the date it started from had before. */
  was: CalendarEvent['rsvp'];
  /** The series itself was being answered, not date by date. */
  whole?: true;
}

export interface ReplyRequest {
  accountId: string;
  eventId: string;
  answer: InviteAnswer;
  scope: ReplyScope;
  /** For the organizer; '' = none. */
  note?: string;
  /** Trying again: `resume` of the last result. */
  resume?: Resume;
}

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

// off         the setting is off
// permission  this Mac's sign-in may not write (or has expired)
// offline     never left this Mac
// refused     Google said no
// gone        the event is not there any more
// unknown     no answer: it may or may not have gone through
// partial     some dates of a series were answered, others not; or it was, and
//             a date's own answer could not be put back
export type WriteFailure = 'off' | 'permission' | 'offline' | 'refused' | 'gone' | 'unknown' | 'partial';

export type WriteResult =
  | { ok: true; events: CalendarEvent[]; /** ISO: later dates were left alone */ until?: string; /** dates that kept an answer of their own */ kept?: number }
  | { ok: false; reason: WriteFailure; message: string; /** what did change (partial) */ events?: CalendarEvent[]; resume?: Resume };

/** Per account: may this Mac's sign-in write? null = could not be asked. */
export interface WriteStatus { enabled: boolean; accounts: Record<string, boolean | null> }

export interface GuestSuggestion {
  email: string;
  name: string;
  /** Past meetings together. */
  meetings: number;
  score: number;
}

/**
 * Can the user answer this event from yCal? `rsvp` alone is not enough: on a
 * colleague's shared calendar it is the COLLEAGUE's answer. Only the copy on
 * an account's own primary calendar is the user's.
 */
export function canAnswer(e: CalendarEvent, calendars: readonly CalendarSummary[]): boolean {
  if (e.rsvp === null || e.status === 'cancelled') return false;
  if (e.attendees?.some((a) => a.self && a.organizer)) return false;
  return calendars.some((c) => c.id === e.calendarId && c.accountId === e.accountId && c.primary);
}

/** Invites still to be answered, soonest first; a series once, at its next date. */
export function unansweredInvites(events: readonly CalendarEvent[], calendars: readonly CalendarSummary[], now: number): CalendarEvent[] {
  const seen = new Set<string>();
  return events
    .filter((e) => e.rsvp === 'needsAction' && Date.parse(e.end) > now && canAnswer(e, calendars))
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
