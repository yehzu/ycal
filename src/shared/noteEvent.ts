// A recording with no calendar event behind it (an ad-hoc Meet, id
// `meet-…`) as a CalendarEvent, so the intents inbox, intent page, side
// panel and map treat it exactly like a calendar meeting: same filing
// actions, same keys, same counts. Assignments key by eventId, which the
// recording already has, so nothing new is written anywhere.
import type { CalendarEvent, MeetingNoteSummary } from './types';

export const NOTE_EVENT_CALENDAR = 'ycal:recording';

export function noteAsEvent(n: MeetingNoteSummary): CalendarEvent {
  const startMs = n.startedAt ?? Date.parse(n.date + 'T00:00:00');
  const endMs = startMs + Math.max(0, n.durationSec) * 1000;
  return {
    id: n.eventId,
    calendarId: NOTE_EVENT_CALENDAR,
    accountId: n.accountId ?? '',
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    allDay: false,
    title: n.title,
    location: null,
    description: null,
    color: '',
    colorId: null,
    htmlLink: null,
    status: 'confirmed',
    eventType: null,
    rsvp: null,
  };
}

export function isNoteEvent(e: Pick<CalendarEvent, 'calendarId'>): boolean {
  return e.calendarId === NOTE_EVENT_CALENDAR;
}

/** Notes whose eventId no calendar event carries, as events (newest list order kept). */
export function noteOnlyEvents(
  notes: readonly MeetingNoteSummary[], eventIds: ReadonlySet<string>, from: number,
): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  const seen = new Set<string>();
  for (const n of notes) {
    if (eventIds.has(n.eventId) || seen.has(n.eventId)) continue;
    const e = noteAsEvent(n);
    if (!(Date.parse(e.start) >= from)) continue;
    seen.add(n.eventId);
    out.push(e);
  }
  return out;
}
