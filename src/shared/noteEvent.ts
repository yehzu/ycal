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

/**
 * The recorder's synthetic id for a Meet no calendar event owns. Only these
 * are ad-hoc: a calendar meeting's note keeps its event's id, and that event
 * may simply not be loaded yet (cold start, offline, hidden calendar) — it
 * must never be mistaken for an ad-hoc meeting, or its series rule is lost.
 */
export function isAdhocRecordingId(eventId: string): boolean {
  return eventId.startsWith('meet-');
}

/** Ad-hoc recordings (`meet-…`) no event carries, starting in [from, to), once each. */
export function noteOnlyEvents(
  notes: readonly MeetingNoteSummary[], eventIds: ReadonlySet<string>, from: number, to = Infinity,
): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  const seen = new Set<string>();
  for (const n of notes) {
    if (!isAdhocRecordingId(n.eventId) || eventIds.has(n.eventId) || seen.has(n.eventId)) continue;
    const e = noteAsEvent(n);
    const at = Date.parse(e.start);
    if (!(at >= from && at < to)) continue;
    seen.add(n.eventId);
    out.push(e);
  }
  return out;
}
